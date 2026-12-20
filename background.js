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
const engine = globalThis.LAEngine || null;
const store = chrome.storage.session || chrome.storage.local;

const EMPTY_STATE = {
  session: null, // {role: 'host' | 'listener', room: 'abc123'}
  status: 'idle', // idle | connecting | waiting | connected | error
  peers: 0,
  peerRoles: [],
  conflict: false,
  message: '',
};

let creatingOffscreen = null;
let stopping = false;
let reviving = null;
let keepAliveTimer = 0;

/* ------------------------------------------------------------------ state -- */

async function getState() {
  const stored = await store.get('state');
  return {...EMPTY_STATE, ...(stored.state || {})};
}

async function setState(patch) {
  const next = {...(await getState()), ...patch};
  await store.set({state: next});
  notifyPopups(next);
  return next;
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
      await chrome.runtime.sendMessage({target: 'offscreen', ...message});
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

let statusQueue = Promise.resolve();

function applyEngineStatus(payload) {
  // The engine emits several status changes in quick succession (connecting ->
  // waiting). Serialize the reads and writes so a slow write cannot land after
  // a newer one and leave the popup showing a stale status.
  const run = () =>
    setState({
      status: payload.status,
      peers: payload.peers || 0,
      peerRoles: payload.peerRoles || [],
      conflict: Boolean(payload.conflict),
      message: payload.message || '',
    }).then((state) => {
      notifyTabs({type: 'session', state});
      return state;
    });
  statusQueue = statusQueue.then(run, run);
  return statusQueue;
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

async function startSession({role, room}) {
  stopping = false;
  const cleanRoom = normalizeRoom(room);
  if (role !== 'host' && role !== 'listener') throw new Error('Invalid role');
  if (cleanRoom.length < 4) throw new Error('Invalid room code');

  await store.set({
    state: {
      ...EMPTY_STATE,
      session: {role, room: cleanRoom},
      status: 'connecting',
    },
  });

  await chrome.alarms.create(WATCHDOG_ALARM, {
    // Firefox clamps periods below one minute; Chrome accepts 30 seconds.
    periodInMinutes: engine ? 1 : 0.5,
  });
  updateKeepAlive();

  if (engine) {
    const snapshot = await engine.join({role, room: cleanRoom});
    await applyEngineStatus(snapshot);
  } else {
    await ensureOffscreen();
    const ok = await sendToOffscreen({type: 'join', role, room: cleanRoom});
    if (!ok) {
      await setState({
        status: 'error',
        message: 'Could not start the sync engine. Try reloading the extension.',
      });
    }
  }

  const state = await getState();
  notifyTabs({type: 'session', state});
  notifyPopups(state);
  return state;
}

async function stopSession(reason = '') {
  stopping = true;
  // Clear the stored session first so a racing alarm cannot revive it.
  await store.set({state: EMPTY_STATE});
  await chrome.alarms.clear(WATCHDOG_ALARM);
  stopKeepAlive();

  if (reviving) {
    try {
      await reviving;
    } catch {
      /* a failed revive does not block leaving */
    }
  }

  if (engine) {
    await engine.leave();
  } else {
    await sendToOffscreen({type: 'leave'}, 3);
    await closeOffscreen();
  }

  notifyTabs({type: 'session', state: EMPTY_STATE, message: reason});
  notifyPopups(EMPTY_STATE);
  stopping = false;
  return EMPTY_STATE;
}

// If the WebRTC host was torn down (browser restart, crash, Chrome reclaiming
// the offscreen document, or Firefox suspending its event page) recreate it and
// rejoin the room.
async function doRevive() {
  const state = await getState();
  if (!state.session) return state;

  if (engine) {
    if (engine.isActive()) return state;
    const snapshot = await engine.join(state.session);
    await applyEngineStatus(snapshot);
    updateKeepAlive();
    return getState();
  }

  if (await hasOffscreen()) return state;
  await ensureOffscreen();
  await sendToOffscreen({type: 'join', ...state.session}, 30);
  return getState();
}

function reviveSession() {
  if (stopping) return getState();
  if (!reviving) {
    reviving = doRevive().finally(() => {
      reviving = null;
    });
  }
  return reviving;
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
      notifyTabs({type: 'peer', data: msg.data});
      sendResponse({ok: true});
      return false;
    }

    if (msg.type === 'peer-joined' || msg.type === 'peer-left') {
      notifyTabs({type: msg.type});
      sendResponse({ok: true});
      return false;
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
