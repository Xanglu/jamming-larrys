'use strict';

// Owns the WebRTC connection. This file deliberately uses no extension APIs so
// the same engine runs in Chrome's offscreen document and in Firefox's
// background event page (Firefox background scripts are DOM pages, unlike
// Chrome's MV3 service worker).
//
// Events:
//   status     -> {status, message, peers, peerRoles, conflict, joined}
//   peer       -> {data, peerId}
//   peerJoined -> {peerId}
//   peerLeft   -> {peerId}

(() => {
  const APP_ID = 'listen-along-yt-v1-7d41c9';

  const lib = globalThis.TrysteroLib;
  const listeners = {
    status: new Set(),
    peer: new Set(),
    peerJoined: new Set(),
    peerLeft: new Set(),
  };

  let room = null;
  let action = null;
  let localRole = null;
  let peerRoles = new Map();
  let greeted = new Set();
  let status = 'idle';
  let message = '';
  let lastError = '';
  let epoch = 0;
  const helloRetryTimers = new Map();

  /* ------------------------------------------------------------- plumbing -- */

  function on(event, callback) {
    const set = listeners[event];
    if (!set) throw new Error(`Unknown engine event: ${event}`);
    set.add(callback);
    return () => set.delete(callback);
  }

  function emit(event, payload) {
    for (const callback of [...listeners[event]]) {
      try {
        callback(payload);
      } catch (error) {
        console.warn('[listen-along] engine listener failed', error);
      }
    }
  }

  function peerRoleList() {
    return [...peerRoles.values()].filter(Boolean);
  }

  function hasConflict() {
    return localRole ? peerRoleList().some((role) => role === localRole) : false;
  }

  function peerCount() {
    if (!room) return 0;
    try {
      return Object.keys(room.getPeers()).length;
    } catch {
      return 0;
    }
  }

  function snapshot() {
    return {
      status,
      message,
      peers: peerCount(),
      peerRoles: peerRoleList(),
      conflict: hasConflict(),
      joined: Boolean(room && action),
    };
  }

  function emitStatus(nextStatus = status, nextMessage = message) {
    status = nextStatus;
    message = nextMessage;
    emit('status', snapshot());
  }

  function clearHelloRetries() {
    for (const timer of helloRetryTimers.values()) clearTimeout(timer);
    helloRetryTimers.clear();
  }

  function sendHello(targetAction, peerId) {
    targetAction.send({t: 'hello', role: localRole}, {target: peerId}).catch(() => {});
  }

  // Re-announce to a peer whose hello has not arrived yet. The first attempt
  // closes the "channel joined just before the action existed" race; the second
  // covers a relay hiccup without retrying forever.
  function scheduleHelloRetry(peerId, myRoom, myAction, myEpoch, attempt = 1) {
    const delay = attempt === 1 ? 3000 : 6000;
    clearTimeout(helloRetryTimers.get(peerId));
    const timer = setTimeout(() => {
      helloRetryTimers.delete(peerId);
      if (myEpoch !== epoch || room !== myRoom || action !== myAction) return;
      let peers = null;
      try {
        peers = myRoom.getPeers();
      } catch {
        return;
      }
      if (!peers || !peers[peerId] || peerRoles.has(peerId)) return;
      sendHello(myAction, peerId);
      if (attempt < 2) scheduleHelloRetry(peerId, myRoom, myAction, myEpoch, attempt + 1);
    }, delay);
    helloRetryTimers.set(peerId, timer);
  }

  function resetRoomState() {
    peerRoles = new Map();
    greeted = new Set();
    lastError = '';
    clearHelloRetries();
  }

  /* --------------------------------------------------------------- joining -- */

  async function leave({silent = false} = {}) {
    const myEpoch = ++epoch;
    const oldRoom = room;
    room = null;
    action = null;
    clearHelloRetries();
    if (oldRoom) {
      try {
        await oldRoom.leave();
      } catch {
        /* already gone */
      }
    }
    if (myEpoch !== epoch) return snapshot();
    resetRoomState();
    localRole = null;
    if (!silent) emitStatus('idle', '');
    return snapshot();
  }

  async function join({role, room: roomId}) {
    const myEpoch = ++epoch;
    const oldRoom = room;
    room = null;
    action = null;
    clearHelloRetries();
    resetRoomState();
    if (oldRoom) {
      try {
        await oldRoom.leave();
      } catch {
        /* already gone */
      }
    }
    if (myEpoch !== epoch) return snapshot();

    localRole = role;
    emitStatus('connecting', 'Reaching the relay network…');

    if (!lib) {
      emitStatus('error', 'The sync engine failed to load.');
      return snapshot();
    }

    let newRoom = null;
    try {
      newRoom = lib.joinRoom(
        {
          appId: APP_ID,
          relayConfig: {redundancy: 4, warnOnRelayFailure: false},
          // Public STUN is enough for most home networks. Add TURN servers here
          // if your users are behind symmetric NATs / strict corporate firewalls.
          rtcConfig: {iceServers: [{urls: ['stun:stun.l.google.com:19302']}]},
        },
        roomId,
        {
          onJoinError: ({peerId, error}) => {
            if (myEpoch !== epoch || room !== newRoom) return;
            lastError = String(error?.message || error);
            console.warn('[listen-along] peer join error', peerId, lastError);
            const remaining = newRoom ? Object.keys(newRoom.getPeers()).length : 0;
            emitStatus(
              remaining ? 'connected' : 'error',
              remaining
                ? ''
                : 'Direct connection failed. One of you may be on a restrictive network.',
            );
          },
        },
      );
    } catch (error) {
      if (myEpoch === epoch) {
        emitStatus('error', `Could not join room: ${error?.message || error}`);
      }
      return snapshot();
    }

    if (myEpoch !== epoch) {
      try {
        await newRoom.leave();
      } catch {
        /* superseded */
      }
      return snapshot();
    }

    room = newRoom;
    action = room.makeAction('sync', {
      onMessage: (data, context) => {
        if (myEpoch !== epoch) return;
        if (!data || typeof data !== 'object') return;
        if (data.t === 'hello') {
          const retry = helloRetryTimers.get(context.peerId);
          if (retry) {
            clearTimeout(retry);
            helloRetryTimers.delete(context.peerId);
          }
          peerRoles.set(context.peerId, data.role);
          if (!greeted.has(context.peerId)) {
            greeted.add(context.peerId);
            // Answer once so both sides learn each other's role.
            action.send({t: 'hello', role: localRole}, {target: context.peerId}).catch(() => {});
          }
          emitStatus();
          return;
        }
        emit('peer', {data, peerId: context.peerId});
      },
    });

    room.onPeerJoin = (peerId) => {
      if (myEpoch !== epoch) return;
      greeted.delete(peerId);
      // Announce our role; the peer answers with theirs. Retry if that hello
      // raced a channel that was not fully open yet.
      sendHello(action, peerId);
      scheduleHelloRetry(peerId, room, action, myEpoch);
      emitStatus('connected');
      emit('peerJoined', {peerId});
    };

    room.onPeerLeave = (peerId) => {
      if (myEpoch !== epoch) return;
      peerRoles.delete(peerId);
      greeted.delete(peerId);
      const retry = helloRetryTimers.get(peerId);
      if (retry) {
        clearTimeout(retry);
        helloRetryTimers.delete(peerId);
      }
      emitStatus(peerCount() ? 'connected' : 'waiting');
      emit('peerLeft', {peerId});
    };

    emitStatus('waiting', 'Room open. Waiting for the other person…');

    // Re-announce periodically in case the very first hello raced a channel
    // that was not fully open yet.
    setTimeout(() => {
      if (myEpoch !== epoch || !room || !action) return;
      action.send({t: 'hello', role: localRole}).catch(() => {});
    }, 3000);

    return snapshot();
  }

  function send(data) {
    const currentAction = action;
    if (!currentAction) return Promise.resolve(false);
    return currentAction.send(data).then(
      () => true,
      (error) => {
        console.warn('[listen-along] send failed', error);
        return false;
      },
    );
  }

  function isActive() {
    return Boolean(room && action);
  }

  globalThis.LAEngine = {on, join, leave, send, snapshot, isActive};
})();
