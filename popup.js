'use strict';

const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const el = {
  idle: document.getElementById('idle-view'),
  active: document.getElementById('active-view'),
  cards: document.querySelector('.cards'),
  hostBtn: document.getElementById('host-btn'),
  listenBtn: document.getElementById('listen-btn'),
  joinForm: document.getElementById('join-form'),
  code: document.getElementById('code'),
  joinBtn: document.getElementById('join-btn'),
  backBtn: document.getElementById('back-btn'),
  dot: document.getElementById('dot'),
  statusText: document.getElementById('status-text'),
  roomCode: document.getElementById('room-code'),
  copyBtn: document.getElementById('copy-btn'),
  roleNote: document.getElementById('role-note'),
  leaveBtn: document.getElementById('leave-btn'),
  error: document.getElementById('error'),
};

let current = null;
let busy = false;
let pollTimer = 0;
let view = 'cards'; // which idle panel is showing: 'cards' | 'join'
const copyState = {room: null, until: 0, timer: 0};

function randomCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

function normalizeCode(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 12);
}

function formatCode(code) {
  return String(code || '').toUpperCase();
}

function send(message) {
  return chrome.runtime.sendMessage({target: 'bg', ...message});
}

function showError(message) {
  el.error.textContent = message;
  el.error.hidden = !message;
}

function setBusy(value) {
  busy = value;
  el.hostBtn.disabled = value;
  el.listenBtn.disabled = value;
  el.joinBtn.disabled = value;
}

function statusLine(state) {
  const line = LarryState.describeStatus({
    surface: 'popup',
    role: state.session?.role || null,
    status: state.status,
    peers: state.peers || 0,
    message: state.message,
    conflict: Boolean(state.conflict),
    hostSite: state.hostSite || null,
  });
  return {text: line.text, tone: line.tone};
}

function renderCopy() {
  const room = formatCode(current?.session?.room);
  const copied = Boolean(room && copyState.room === room && Date.now() < copyState.until);
  el.copyBtn.textContent = copied ? 'Copied ✓' : 'Copy invite';
}

function resetCopy() {
  clearTimeout(copyState.timer);
  copyState.timer = 0;
  copyState.room = null;
  copyState.until = 0;
  renderCopy();
}

function renderIdleView() {
  el.joinForm.hidden = view !== 'join';
  el.cards.hidden = view === 'join';
}

function render(state) {
  current = state || null;
  const session = state?.session;

  if (!session) {
    el.idle.hidden = false;
    el.active.hidden = true;
    resetCopy();
    renderIdleView();
    return;
  }

  view = 'cards';
  el.idle.hidden = true;
  el.active.hidden = false;

  const line = statusLine(state);
  el.dot.className = `dot ${line.tone}`;
  el.statusText.textContent = line.text;

  el.roomCode.textContent = formatCode(session.room);
  renderCopy();

  if (state.conflict) {
    el.roleNote.textContent =
      session.role === 'host'
        ? 'You are both hosting this room. Leave and rejoin as a listener on one side.'
        : 'You are both listeners in this room. Leave and rejoin as the host on one side.';
  } else if (session.role === 'host') {
    el.roleNote.textContent =
      'Play, pause or seek on YouTube, tune stations on Radio Garden, or play tracks on Spotify — your listener follows. Keep this window open.';
  } else {
    el.roleNote.textContent =
      'Playback is controlled by the host. Keep this window open so the connection stays alive.';
  }

  if (state.status === 'error' && state.message) {
    showError(state.message);
  } else {
    showError('');
  }
}

async function refresh() {
  try {
    const response = await send({type: 'get-state'});
    if (response?.ok) render(response.state);
  } catch {
    /* service worker is starting up; polling will retry */
  }
}

async function start(role, room) {
  if (busy) return;
  setBusy(true);
  showError('');
  try {
    const response = await send({type: 'start', role, room});
    if (!response?.ok) {
      showError(response?.error || 'Could not start the session.');
      return;
    }
    render(response.state);
    if (role === 'host') {
      el.joinForm.hidden = true;
    }
  } finally {
    setBusy(false);
  }
}

el.hostBtn.addEventListener('click', () => {
  start('host', randomCode());
});

el.listenBtn.addEventListener('click', () => {
  view = 'join';
  el.cards.hidden = true;
  el.joinForm.hidden = false;
  el.code.value = '';
  el.code.focus();
});

el.backBtn.addEventListener('click', () => {
  view = 'cards';
  renderIdleView();
  showError('');
});

el.joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const room = normalizeCode(el.code.value);
  if (room.length < 4) {
    showError('Enter the room code your host shared with you.');
    el.code.focus();
    return;
  }
  start('listener', room);
});

el.copyBtn.addEventListener('click', async () => {
  const room = formatCode(current?.session?.room);
  if (!room) return;
  try {
    await navigator.clipboard.writeText(room);
    copyState.room = room;
    copyState.until = Date.now() + 1600;
    clearTimeout(copyState.timer);
    copyState.timer = setTimeout(() => {
      copyState.timer = 0;
      renderCopy();
    }, 1600);
    renderCopy();
  } catch {
    showError(`Copy failed. Share this code manually: ${room}`);
  }
});

el.leaveBtn.addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  try {
    await send({type: 'stop'});
  } finally {
    setBusy(false);
    view = 'cards';
    resetCopy();
    render({session: null});
    renderIdleView();
    showError('');
    refresh();
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target === 'popup' && msg.type === 'state') render(msg.state);
});

refresh();
pollTimer = setInterval(refresh, 1000);
window.addEventListener('unload', () => {
  clearInterval(pollTimer);
  clearTimeout(copyState.timer);
});
