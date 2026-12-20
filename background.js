'use strict';

// Cross-browser router. Chrome runs this as a service worker and keeps the
// WebRTC connection in offscreen.html. Firefox runs this as an event page and
// loads engine.js into the same page (manifest.json lists both background
// shapes; Chrome ignores `scripts`, Firefox ignores `service_worker`).
//
// The popup and the page content scripts never talk to each other directly.

const OFFSCREEN_URL = 'offscreen.html';
const PAGE_URLS = [
  'https://www.youtube.com/*',
  'https://radio.garden/*',
  'https://open.spotify.com/*',
];
const WATCHDOG_ALARM = 'listen-along-watchdog';
const JOIN_GRACE_MS = 20_000;
const engine = globalThis.LAEngine || null;
const store = chrome.storage.session || chrome.storage.local;

const EMPTY_STATE = {
  session: null, // {role: 'host' | 'listener', room: 'abc123'}
  status: 'idle', // idle | connecting | waiting | connected | reviving | error
  generation: 0,
  joined: false,
  transport: 'idle', // idle | joining | joined
  joinStartedAt: 0,
  hostSite: null, // 'yt' | 'rg' | 'sp' — what the host is on, for the popup
  peers: 0,
  peerRoles: [],
  conflict: false,
  message: '',
};

let creatingOffscreen = null;
let keepAliveTimer = 0;

/* ------------------------------------------------------------------ state -- */

async function readState() {
  const stored = await store.get('state');
  return {...EMPTY_STATE, ...(stored.state || {})};
}

let stateQueue = Promise.resolve();
let lifecycleQueue = Promise.resolve();

function getState() {
  return stateQueue.then(readState, readState);
}

// All writes are serialized so concurrent status messages cannot lose patches.
function enqueueState(task) {
  const run = stateQueue.then(task, task);
  stateQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function setState(patch) {
  return enqueueState(async () => {
    const next = {...(await readState()), ...patch};
    await store.set({state: next});
    notifyPopups(next);
    return next;
  });
}

function replaceState(next) {
  return enqueueState(async () => {
    const state = {...EMPTY_STATE, ...next};
    await store.set({state});
    notifyPopups(state);
    return state;
  });
}

// Start, stop and revive are lifecycle transitions. Running them one at a time
// makes a late start/stop unable to resurrect or tear down a newer session.
function runLifecycle(task) {
  const run = lifecycleQueue.then(task, task);
  lifecycleQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function nextGeneration(state) {
  return Number(state.generation || 0) + 1;
}

function normalizeSite(site) {
  if (site === 'rg' || site === 'radio-garden') return 'rg';
  if (site === 'yt' || site === 'youtube') return 'yt';
  if (site === 'sp' || site === 'spotify') return 'sp';
  return null;
}

function notifyPopups(state) {
  chrome.runtime.sendMessage({target: 'popup', type: 'state', state}).catch(() => {});
}

async function notifyTabs(payload) {
  try {
    const tabs = await chrome.tabs.query({url: PAGE_URLS});
    await Promise.all(
      tabs.map((tab) =>
        chrome.tabs.sendMessage(tab.id, {target: 'page', ...payload}).catch(() => {}),
      ),
    );
  } catch {
    /* no tabs, or the browser is shutting down */
  }
}

/* -------------------------------------------------------------- offscreen -- */

async function hasOffscreen() {
  if (engine) return true;
  if (!chrome.runtime.getContexts) return false;
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (engine || (await hasOffscreen())) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ['WEB_RTC', 'AUDIO_PLAYBACK'],
        justification:
          'Holds the peer-to-peer WebRTC connection used to sync YouTube, Radio Garden and Spotify playback.',
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function closeOffscreen() {
  if (engine) return;
  if (await hasOffscreen()) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

async function sendToOffscreen(message, attempts = 30) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await chrome.runtime.sendMessage({target: 'offscreen', ...message});
      if (response && response.ok === false) return false;
      return true;
    } catch {
      // The offscreen document may still be loading.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  console.warn('[listen-along] offscreen document is not responding');
  return false;
}

/* ----------------------------------------------------------------- engine -- */

function applyEngineStatus(payload) {
  return enqueueState(async () => {
    const current = await readState();
    if (!current.session) return current;
    if (
      payload.generation != null &&
      Number(payload.generation) !== Number(current.generation)
    ) {
      return current;
    }
    const joined =
      payload.joined != null
        ? Boolean(payload.joined)
        : ['waiting', 'connected'].includes(payload.status);
    const next = {
      ...current,
      status: payload.status,
      peers: payload.peers || 0,
      peerRoles: payload.peerRoles || [],
      conflict: Boolean(payload.conflict),
      message: payload.message || '',
      joined,
      transport: joined
        ? 'joined'
        : payload.status === 'connecting'
          ? 'joining'
          : 'idle',
    };
    await store.set({state: next});
    notifyPopups(next);
    notifyTabs({type: 'session', state: next});
    return next;
  });
}

async function generationMatches(msg) {
  const state = await getState();
  if (!state.session) return false;
  if (msg.generation == null) return true;
  return Number(msg.generation) === Number(state.generation);
}

// Firefox runs the engine in this same page, so wire its events directly.
// These listeners must be registered synchronously at startup so a suspended
// event page can be woken by an incoming peer message.
if (engine) {
  engine.on('status', (payload) => {
    applyEngineStatus(payload).catch(() => {});
  });
  engine.on('peer', ({data}) => {
    notifyTabs({type: 'peer', data});
  });
  engine.on('peerJoined', () => {
    notifyTabs({type: 'peer-joined'});
  });
  engine.on('peerLeft', () => {
    notifyTabs({type: 'peer-left'});
  });
}

function broadcastToPeers(data) {
  if (engine) return engine.send(data);
  return sendToOffscreen({type: 'broadcast', data}, 3);
}

/* ---------------------------------------------------------------- session -- */

function normalizeRoom(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 12);
}

function startSession({role, room}) {
  return runLifecycle(async () => {
    const cleanRoom = normalizeRoom(room);
    if (role !== 'host' && role !== 'listener') throw new Error('Invalid role');
    if (cleanRoom.length < 4) throw new Error('Invalid room code');

    const current = await getState();
    const generation = nextGeneration(current);

    await replaceState({
      generation,
      session: {role, room: cleanRoom},
      status: 'connecting',
      transport: 'joining',
      joinStartedAt: Date.now(),
    });

    await chrome.alarms.create(WATCHDOG_ALARM, {
      // Firefox clamps periods below one minute; Chrome accepts 30 seconds.
      periodInMinutes: engine ? 1 : 0.5,
    });
    updateKeepAlive();

    if (engine) {
      try {
        const snapshot = await engine.join({role, room: cleanRoom, generation});
        await applyEngineStatus({...snapshot, generation});
      } catch (error) {
        await setState({
          status: 'error',
          joined: false,
          transport: 'idle',
          message: `Could not start the sync engine: ${error?.message || error}`,
        });
      }
    } else {
      try {
        await ensureOffscreen();
        const ok = await sendToOffscreen({type: 'join', role, room: cleanRoom, generation});
        if (!ok) {
          await setState({
            status: 'error',
            joined: false,
            transport: 'idle',
            message: 'Could not start the sync engine. Try reloading the extension.',
          });
        }
      } catch {
        await setState({
          status: 'error',
          joined: false,
          transport: 'idle',
          message: 'Could not start the sync engine. Try reloading the extension.',
        });
      }
    }

    const state = await getState();
    notifyTabs({type: 'session', state});
    notifyPopups(state);
    return state;
  });
}

function stopSession(reason = '') {
  return runLifecycle(async () => {
    const current = await getState();
    const generation = nextGeneration(current);
    // Clear the stored session first so a racing alarm cannot revive it.
    const empty = await replaceState({...EMPTY_STATE, generation});
    await chrome.alarms.clear(WATCHDOG_ALARM);
    stopKeepAlive();

    if (engine) {
      await engine.leave();
    } else {
      await sendToOffscreen({type: 'leave'}, 3);
      await closeOffscreen();
    }

    notifyTabs({type: 'session', state: empty, message: reason});
    notifyPopups(empty);
    return empty;
  });
}

// If the WebRTC host was torn down (browser restart, crash, Chrome reclaiming
// the offscreen document, or Firefox suspending its event page) recreate it and
// rejoin the room.
function reviveSession() {
  return runLifecycle(async () => {
    const state = await getState();
    if (!state.session) return state;
    if (
      state.transport === 'joining' &&
      Date.now() - (state.joinStartedAt || 0) < JOIN_GRACE_MS
    ) {
      return state;
    }

    if (engine) {
      if (engine.isActive()) return state;
      const reviving = await setState({
        status: 'reviving',
        transport: 'joining',
        joinStartedAt: Date.now(),
      });
      notifyTabs({type: 'session', state: reviving});
      const snapshot = await engine.join({
        ...state.session,
        generation: state.generation,
      });
      await applyEngineStatus({...snapshot, generation: state.generation});
      updateKeepAlive();
      return getState();
    }

    if (await hasOffscreen()) return state;
    const reviving = await setState({
      status: 'reviving',
      transport: 'joining',
      joinStartedAt: Date.now(),
    });
    notifyTabs({type: 'session', state: reviving});
    try {
      await ensureOffscreen();
      const ok = await sendToOffscreen(
        {type: 'join', ...state.session, generation: state.generation},
        30,
      );
      if (!ok) {
        return setState({
          status: 'error',
          joined: false,
          transport: 'idle',
          message: 'Could not restart the sync engine. Leave and rejoin the room.',
        });
      }
    } catch {
      return setState({
        status: 'error',
        joined: false,
        transport: 'idle',
        message: 'Could not restart the sync engine. Leave and rejoin the room.',
      });
    }
    return getState();
  });
}

/* -------------------------------------------------------------- keepalive -- */

// Firefox unloads event pages after roughly 30 seconds without activity, which
// would kill the WebRTC connection. While a session exists, touch an extension
// API on an interval so the page stays alive. (Chrome's service worker does not
// need this; the offscreen document's silent audio loop keeps it alive.)
function updateKeepAlive() {
  if (!engine || keepAliveTimer) return;
  keepAliveTimer = setInterval(async () => {
    const state = await getState().catch(() => EMPTY_STATE);
    if (!state.session) {
      stopKeepAlive();
      return;
    }
    try {
      const result = chrome.runtime.getPlatformInfo?.();
      if (result?.catch) result.catch(() => {});
    } catch {
      /* the browser is shutting down */
    }
  }, 20_000);
}

function stopKeepAlive() {
  if (!keepAliveTimer) return;
  clearInterval(keepAliveTimer);
  keepAliveTimer = 0;
}

/* --------------------------------------------------------------- messages -- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  // ---- from the popup ------------------------------------------------------
  if (msg.target === 'bg') {
    if (msg.type === 'get-state') {
      reviveSession()
        .then((state) => sendResponse({ok: true, state}))
        .catch((err) => sendResponse({ok: false, error: String(err)}));
      return true;
    }

    if (msg.type === 'start') {
      startSession(msg)
        .then((state) => sendResponse({ok: true, state}))
        .catch((err) => sendResponse({ok: false, error: String(err?.message || err)}));
      return true;
    }

    if (msg.type === 'stop') {
      stopSession()
        .then((state) => sendResponse({ok: true, state}))
        .catch((err) => sendResponse({ok: false, error: String(err)}));
      return true;
    }

    // ---- from the offscreen peer connection (Chrome) -----------------------
    if (msg.type === 'offscreen-status') {
      applyEngineStatus(msg)
        .then(() => sendResponse({ok: true}))
        .catch(() => sendResponse({ok: false}));
      return true;
    }

    if (msg.type === 'peer-message') {
      generationMatches(msg)
        .then((current) => {
          if (current) notifyTabs({type: 'peer', data: msg.data});
          sendResponse({ok: true});
        })
        .catch(() => sendResponse({ok: false}));
      return true;
    }

    if (msg.type === 'peer-joined' || msg.type === 'peer-left') {
      generationMatches(msg)
        .then((current) => {
          if (current) notifyTabs({type: msg.type});
          sendResponse({ok: true});
        })
        .catch(() => sendResponse({ok: false}));
      return true;
    }

    if (msg.type === 'offscreen-ping') {
      sendResponse({ok: true});
      return false;
    }

    // ---- from a page content script ----------------------------------------
    if (msg.type === 'hello') {
      reviveSession()
        .then((state) => {
          notifyTabs({type: 'session', state});
          sendResponse({ok: true, state});
        })
        .catch(() => sendResponse({ok: false}));
      return true;
    }

    if (msg.type === 'host-site') {
      const site = normalizeSite(msg.site);
      if (!site) {
        sendResponse({ok: false});
        return false;
      }
      getState()
        .then((current) => {
          if (!current.session || current.hostSite === site) return current;
          return setState({hostSite: site});
        })
        .then((state) => sendResponse({ok: true, state}))
        .catch(() => sendResponse({ok: false}));
      return true;
    }

    if (msg.type === 'broadcast') {
      broadcastToPeers(msg.data)
        .then((ok) => sendResponse({ok}))
        .catch(() => sendResponse({ok: false}));
      return true;
    }

    if (msg.type === 'request-revive') {
      reviveSession()
        .then((state) => {
          notifyTabs({type: 'session', state});
          sendResponse({ok: true, state});
        })
        .catch(() => sendResponse({ok: false}));
      return true;
    }

    // Keeps a Firefox event page awake while a tab is in a room.
    if (msg.type === 'ping') {
      sendResponse({ok: true});
      return false;
    }
  }

  return false;
});

/* ---------------------------------------------------------------- alarms -- */

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== WATCHDOG_ALARM) return;
  reviveSession().catch(() => {});
});

chrome.runtime.onStartup?.addListener(() => {
  // Offscreen documents and event-page memory do not survive a browser restart;
  // make the user rejoin instead of silently pretending the room is still live.
  store.set({state: EMPTY_STATE}).catch(() => {});
  chrome.alarms.clear(WATCHDOG_ALARM);
  stopKeepAlive();
});

chrome.runtime.onInstalled?.addListener(() => {
  chrome.alarms.clear(WATCHDOG_ALARM);
});

// Firefox may have suspended this event page while a room was active. Restore
// the room as soon as the page starts again.
if (engine) {
  reviveSession().catch(() => {});
}
