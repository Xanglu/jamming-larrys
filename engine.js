'use strict';

// Owns the WebRTC connection. This file deliberately uses no extension APIs so
// the same engine runs in Chrome's offscreen document and in Firefox's
// background event page (Firefox background scripts are DOM pages, unlike
// Chrome's MV3 service worker).
//
// Events:
//   status     -> {status, message, peers, peerRoles, conflict}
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
    };
  }

  function emitStatus(nextStatus = status, nextMessage = message) {
    status = nextStatus;
    message = nextMessage;
    emit('status', snapshot());
  }

  function resetRoomState() {
    peerRoles = new Map();
    greeted = new Set();
    lastError = '';
  }

  /* --------------------------------------------------------------- joining -- */

  async function leave({silent = false} = {}) {
    const oldRoom = room;
    room = null;
    action = null;
    if (oldRoom) {
      try {
        await oldRoom.leave();
      } catch {
        /* already gone */
      }
    }
    resetRoomState();
    if (!silent) emitStatus('idle', '');
  }

  async function join({role, room: roomId}) {
    await leave({silent: true});

    localRole = role;
    emitStatus('connecting', 'Reaching the relay network…');

    if (!lib) {
      emitStatus('error', 'The sync engine failed to load.');
      return snapshot();
    }

    try {
      room = lib.joinRoom(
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
            lastError = String(error?.message || error);
            console.warn('[listen-along] peer join error', peerId, lastError);
            emitStatus(
              'error',
              'Direct connection failed. One of you may be on a restrictive network.',
            );
          },
        },
      );
    } catch (error) {
      emitStatus('error', `Could not join room: ${error?.message || error}`);
      return snapshot();
    }

    action = room.makeAction('sync', {
      onMessage: (data, context) => {
        if (!data || typeof data !== 'object') return;
        if (data.t === 'hello') {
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
      greeted.delete(peerId);
      // Announce our role; the peer answers with theirs.
      action.send({t: 'hello', role: localRole}, {target: peerId}).catch(() => {});
      emitStatus('connected');
      emit('peerJoined', {peerId});
    };

    room.onPeerLeave = (peerId) => {
      peerRoles.delete(peerId);
      greeted.delete(peerId);
      emitStatus(peerCount() ? 'connected' : 'waiting');
      emit('peerLeft', {peerId});
    };

    emitStatus('waiting', 'Room open. Waiting for the other person…');

    // Re-announce periodically in case the very first hello raced a channel
    // that was not fully open yet.
    setTimeout(() => {
      if (!room) return;
      action.send({t: 'hello', role: localRole}).catch(() => {});
    }, 3000);

    return snapshot();
  }

  function send(data) {
    if (!action) return Promise.resolve(false);
    return action.send(data).then(
      () => true,
      (error) => {
        console.warn('[listen-along] send failed', error);
        return false;
      },
    );
  }

  function isActive() {
    return Boolean(room);
  }

  globalThis.LAEngine = {on, join, leave, send, snapshot, isActive};
})();
