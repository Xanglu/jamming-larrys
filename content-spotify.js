'use strict';

// Runs on open.spotify.com. Spotify's web player is a single-page app with a
// now-playing bar. This script reads that bar and clicks the same controls a
// person would, so it needs no Spotify account API, OAuth client or Premium
// plan. Both people must be signed in to open.spotify.com and the host must
// play music in that tab (the desktop app is invisible to the extension).

const SITE = 'sp';
const TRACK_PATH = /^\/(track|episode)\/([A-Za-z0-9]+)/;

const S = {
  role: null, // 'host' | 'listener'
  room: null,
  status: 'idle', // idle | connecting | waiting | connected | error
  peers: 0,
  conflict: false,
  message: '',
  remote: null, // {uri, title, artist, pos, dur, playing, ad, idle, at}
  away: false,
  otherSite: null,
  hostSite: null, // 'yt' | 'rg' | 'sp' — what the host announced it is on
  lastHostMessageAt: 0,
  mode: 'none',
  applyingUntil: 0,
  blockedUntil: 0,
  navigatingUntil: 0,
  startAttemptAt: 0,
  lastPressAt: 0,
  requestAt: 0,
  hostSendTimer: 0,
  hostSig: '',
  hostUri: '',
  hostPos: 0,
  hostPosAt: 0,
  hostPlaying: false,
  lastToastAt: 0,
  toastTimer: 0,
  ui: null,
};

const OWN_SITE = SITE;
const now = () => Date.now();
const isApplying = () => Date.now() < S.applyingUntil;
const markApplying = (ms = 1500) => {
  S.applyingUntil = Date.now() + ms;
};

function listenerMode() {
  return LarryState.deriveListenerMode({
    role: S.role,
    peers: S.peers,
    conflict: S.conflict,
    remote: S.remote,
    away: S.away,
    otherSite: Boolean(S.otherSite),
    lastMessageAt: S.lastHostMessageAt,
    now: now(),
    staleAfter: LarryState.STALE_AFTER_MS,
  });
}

function refreshMode() {
  const mode = listenerMode();
  if (mode !== S.mode) {
    S.mode = mode;
    renderUI();
  }
  return mode;
}

function isFollowing() {
  return listenerMode() === LarryState.MODE.FOLLOWING;
}

// Record what the host is on, tell the background so the popup can show it,
// and tell the listener which site the host is on when it differs.
function noteHostSite(site) {
  const normalized = LarryState.normalizeSite(site);
  if (!normalized || S.hostSite === normalized) return;
  const previous = S.hostSite;
  S.hostSite = normalized;
  if (S.role === 'listener') {
    S.otherSite = normalized !== OWN_SITE ? normalized : null;
  }
  post({type: 'host-site', site: normalized}).catch(() => {});
  if (
    S.role === 'listener' &&
    S.peers > 0 &&
    normalized !== OWN_SITE &&
    previous !== normalized
  ) {
    toast(`Host is on ${LarryState.siteLabel(normalized)}`);
  }
  renderUI();
}

/* ------------------------------------------------------------- spotify DOM -- */

const bar = () => document.querySelector('[data-testid="now-playing-bar"]');
const playButton = () => document.querySelector('[data-testid="control-button-playpause"]');
const progressBar = () => document.querySelector('[data-testid="playback-progressbar"]');

function loggedIn() {
  // Signed-out pages show Log in / Sign up buttons and a "Preview of Spotify"
  // bar. A signed-in player renders the user menu in the top bar instead.
  if (
    document.querySelector(
      '[data-testid="login-button"], [data-testid="signup-button"], [data-testid="signup-bar"]',
    )
  ) {
    return false;
  }
  const player = bar();
  if (!player) return false;
  if (
    document.querySelector(
      '[data-testid="user-widget-link"], [data-testid="user-widget"], [data-testid="user-avatar"]',
    )
  ) {
    return true;
  }
  // Last resort: the signed-out bar always says "Preview of Spotify".
  return !/preview of spotify/i.test(player.textContent || '');
}

function trackTitleLink() {
  const player = bar();
  if (!player) return null;
  return (
    player.querySelector('a[data-testid="context-item-link"]') ||
    player.querySelector('[data-testid="context-item-info-title"] a') ||
    player.querySelector('a[href^="/track/"], a[href^="/episode/"]')
  );
}

function uriFromPath(path) {
  const match = String(path || '').match(TRACK_PATH);
  return match ? `${match[1]}:${match[2]}` : '';
}

function uriFromSpotifyUri(value) {
  const match = String(value || '').match(/^spotify:(track|episode):([A-Za-z0-9]+)$/);
  return match ? `${match[1]}:${match[2]}` : '';
}

function uriFromHref(href) {
  try {
    const url = new URL(href, location.origin);
    return uriFromPath(url.pathname) || uriFromSpotifyUri(url.searchParams.get('uri'));
  } catch {
    return '';
  }
}

function cleanText(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function widgetTitleMeta() {
  const widget = bar()?.querySelector('[data-testid="now-playing-widget-v2"]');
  const label = widget?.getAttribute('aria-label') || '';
  const match = label.match(/^Now playing:\s*(.+?)\s+by\s+(.+)$/i);
  return match ? {title: match[1].trim(), artist: match[2].trim()} : {title: '', artist: ''};
}

function trackMeta() {
  const player = bar();
  if (!player) return {title: '', artist: ''};
  const link = trackTitleLink();
  const fromLabel = widgetTitleMeta();
  let media = null;
  try {
    media = navigator.mediaSession?.metadata || null;
  } catch {
    media = null;
  }
  const titleEl = player.querySelector('[data-testid="context-item-info-title"]');
  const artistEl = player.querySelector(
    '[data-testid="context-item-info-artist"], [data-testid="context-item-info-subtitles"], ' +
      '[data-testid="now-playing-widget-v2-byline"]',
  );
  let title =
    titleEl?.textContent?.trim() ||
    link?.textContent?.trim() ||
    fromLabel.title ||
    media?.title ||
    '';
  let artist = artistEl?.textContent?.trim() || fromLabel.artist || media?.artist || '';

  if (!artist && link) {
    // The link's accessible name is sometimes "Song title • Artist".
    const parts = (link.getAttribute('aria-label') || '').split(/\s*[·•]\s*/);
    if (parts.length > 1) {
      title = title || parts[0].trim();
      artist = parts.slice(1).join(' · ').trim();
    }
  }
  if (!artist) {
    const artistLink = player.querySelector('a[href^="/artist/"]');
    if (artistLink) artist = artistLink.textContent.trim();
  }

  return {title: title.slice(0, 160), artist: artist.slice(0, 160)};
}

// The now-playing bar's title link points at the track's album, not the
// track. Find the track id from whichever DOM element actually has it:
// the animated equaliser row while playing, the current track's row while
// paused, the Now Playing view's context link, or the track page URL.
function playingRowUri() {
  const equaliser = document.querySelector(
    '[data-testid="tracklist-row"] img[src*="equaliser"], [role="row"] img[src*="equaliser"]',
  );
  if (!equaliser) return '';
  const row = equaliser.closest('[data-testid="tracklist-row"], [role="row"]');
  const anchor = row?.querySelector(
    'a[data-testid="internal-track-link"], a[href*="/track/"], a[href*="/episode/"]',
  );
  return uriFromHref(anchor?.getAttribute('href'));
}

function nowPlayingViewUri() {
  const anchors = document.querySelectorAll(
    'aside[aria-label="Now playing view"] a[href], [data-testid="now-playing-view"] a[href]',
  );
  for (const anchor of anchors) {
    try {
      const url = new URL(anchor.getAttribute('href'), location.origin);
      const uri = uriFromSpotifyUri(url.searchParams.get('uri'));
      if (uri) return uri;
    } catch {
      /* ignore malformed links */
    }
  }
  return '';
}

function rowUriForMeta(meta) {
  const wantedTitle = cleanText(meta.title);
  if (!wantedTitle) return '';
  const wantedArtist = cleanText(meta.artist);
  let titleOnly = '';
  const anchors = document.querySelectorAll(
    'a[data-testid="internal-track-link"][href*="/track/"], ' +
      'a[data-testid="internal-track-link"][href*="/episode/"], ' +
      '[data-testid="tracklist-row"] a[href^="/track/"], ' +
      '[data-testid="tracklist-row"] a[href^="/episode/"]',
  );
  for (const anchor of anchors) {
    if (cleanText(anchor.textContent) !== wantedTitle) continue;
    const uri = uriFromHref(anchor.getAttribute('href'));
    if (!uri) continue;
    const row = anchor.closest('[data-testid="tracklist-row"], [role="row"]');
    const rowText = cleanText(row?.innerText || anchor.parentElement?.textContent || '');
    if (!wantedArtist || rowText.includes(wantedArtist)) return uri;
    if (!titleOnly) titleOnly = uri;
  }
  return titleOnly;
}

function pageHeadingMatches(meta) {
  const wanted = cleanText(meta.title);
  if (!wanted) return false;
  const headings = document.querySelectorAll(
    'main h1, [data-testid="entityTitle"] h1, [data-testid="entityTitle"]',
  );
  for (const heading of headings) {
    const text = cleanText(heading.textContent);
    if (!text) continue;
    if (text === wanted) return true;
    // Track titles often add suffixes like "- 2022 Remaster".
    if (wanted.startsWith(`${text} `) || text.startsWith(`${wanted} `)) return true;
  }
  return false;
}

function currentUri() {
  const playing = playingRowUri();
  if (playing) return playing;

  const meta = trackMeta();
  const page = pageUri();
  if (page && meta.title) {
    const heading = document.querySelector(
      'main h1, [data-testid="entityTitle"] h1, [data-testid="entityTitle"]',
    );
    // On the track's own page its URL is authoritative. Other lists on the
    // page can contain duplicate releases with the same title and artist.
    if (!heading || pageHeadingMatches(meta)) return page;
  }

  const view = nowPlayingViewUri();
  if (view) return view;

  return rowUriForMeta(meta);
}

function pageUri() {
  return uriFromPath(location.pathname);
}

function uriPath(uri) {
  const [type, id] = String(uri || '').split(':');
  if ((type !== 'track' && type !== 'episode') || !id) return '';
  return `/${type}/${id}`;
}

function isPlaying() {
  const button = playButton();
  if (!button || button.disabled || !loggedIn()) return false;
  const label = (button.getAttribute('aria-label') || '').trim().toLowerCase();
  if (label === 'pause') return true;
  if (label === 'play') return false;
  const pressed = button.getAttribute('aria-pressed');
  if (pressed === 'true') return true;
  if (pressed === 'false') return false;
  return Boolean(
    button.querySelector('[data-testid="control-button-pause"], [data-testid="pause-icon"]'),
  );
}

function isAd() {
  const player = bar();
  if (!player || !loggedIn()) return false;
  if (
    player.querySelector(
      '[data-testid="advertisement"], [data-testid="ad-banner"], [data-testid="ad"]',
    )
  ) {
    return true;
  }
  // During an ad the now-playing bar shows an advertisement label instead of
  // the track info.
  return /advertisement|ad break|advertising|sponsored/i.test(player.innerText || '');
}

function parseClock(text) {
  const parts = String(text || '')
    .trim()
    .split(':')
    .map((part) => Number(part));
  if (!parts.length || parts.some((part) => !Number.isFinite(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function firstText(selectors) {
  for (const selector of selectors) {
    const el = bar()?.querySelector(selector) || document.querySelector(selector);
    if (el && el.textContent?.trim()) return el.textContent;
  }
  return '';
}

function readProgress() {
  const el = progressBar();
  if (!el) return {pos: 0, dur: 0};

  const durationText = firstText([
    '[data-testid="playback-duration"]',
    '[data-testid="playback_duration"]',
  ]);
  const positionText = firstText([
    '[data-testid="playback-position"]',
    '[data-testid="player-position"]',
    '.playback-bar__progress-time-elapsed',
  ]);
  const input = el.querySelector('input[type="range"]');
  const visual = el.querySelector('[data-testid="progress-bar"]');

  let dur = parseClock(durationText);
  let pos = parseClock(positionText);
  let ratio = NaN;

  // The visual progress bar carries the live position as a CSS percentage.
  // Spotify updates --progress-bar-transform continuously while playing.
  if (visual) {
    const raw = (
      visual.style.getPropertyValue('--progress-bar-transform') ||
      getComputedStyle(visual).getPropertyValue('--progress-bar-transform') ||
      ''
    ).trim();
    const match = raw.match(/-?[\d.]+/);
    if (match) {
      let pct = Number(match[0]);
      if (Number.isFinite(pct)) {
        if (pct < 0) pct += 100;
        ratio = Math.min(1, Math.max(0, pct / 100));
      }
    }
  }

  // Spotify's hidden range input is measured in milliseconds for real tracks
  // (min 0, max duration, value position). While logged out it is disabled and
  // reports max=0, so it must not be trusted then.
  if (input) {
    const min = Number(input.min || 0);
    const max = Number(input.max || 0);
    const value = Number(input.value);
    if (Number.isFinite(max) && max > min) {
      const ms = max > 5000;
      const scale = ms ? 1000 : 1;
      const inputDur = max / scale;
      const inputPos = Math.max(0, (Number.isFinite(value) ? value : 0) - min) / scale;
      if (!(dur > 0)) dur = inputDur;
      if (!Number.isFinite(ratio)) {
        ratio = Math.min(1, Math.max(0, (Number.isFinite(value) ? value - min : 0) / (max - min)));
      }
      if (!(pos > 0) && inputPos > 0) pos = inputPos;
    } else {
      const match = String(input.getAttribute('aria-valuetext') || '').match(
        /(\d+:\d+(?::\d+)?)\s*\/\s*(\d+:\d+(?::\d+)?)/,
      );
      if (match) {
        if (!(pos > 0)) pos = parseClock(match[1]);
        if (!(dur > 0)) dur = parseClock(match[2]);
      }
    }
  }

  if (dur > 0 && Number.isFinite(ratio)) pos = ratio * dur;

  return {
    pos: Math.max(0, Number.isFinite(pos) ? pos : 0),
    dur: Math.max(0, Number.isFinite(dur) ? dur : 0),
  };
}

/* --------------------------------------------------------------- messaging -- */

function post(message) {
  try {
    return chrome.runtime.sendMessage({target: 'bg', ...message});
  } catch {
    return Promise.resolve();
  }
}

function send(data) {
  if (!S.role || S.conflict || S.peers < 1) return;
  post({type: 'broadcast', data}).catch(() => {});
}

function requestState() {
  if (S.role !== 'listener' || S.conflict) return;
  if (now() - S.requestAt < 1200) return;
  S.requestAt = now();
  send({t: 'request'});
}

function hostSnapshot() {
  const uri = currentUri();
  const meta = trackMeta();
  const progress = readProgress();
  return {
    t: 'state',
    site: SITE,
    uri,
    title: meta.title,
    artist: meta.artist,
    pos: progress.pos,
    dur: progress.dur,
    playing: uri ? isPlaying() : false,
    ad: isAd(),
    idle: !uri,
    at: Date.now(),
  };
}

function sendFullState() {
  if (S.role !== 'host' || S.conflict) return;
  send(hostSnapshot());
}

function queueHostState(delay = 80) {
  if (S.role !== 'host' || S.conflict) return;
  clearTimeout(S.hostSendTimer);
  S.hostSendTimer = setTimeout(sendFullState, delay);
}

/* ----------------------------------------------------------------- session -- */

function applySession(state) {
  const previousRole = S.role;
  const previousPeers = S.peers;

  S.role = state?.session?.role || null;
  S.room = state?.session?.room || null;
  S.status = state?.status || 'idle';
  S.peers = state?.peers || 0;
  S.conflict = Boolean(state?.conflict);
  S.message = state?.message || '';

  if (!S.role) {
    teardown();
    return;
  }

  if (S.peers === 0 && previousPeers > 0) {
    S.remote = null;
    S.away = false;
    S.otherSite = null;
    S.lastHostMessageAt = 0;
    S.blockedUntil = 0;
  }

  if (state?.hostSite) {
    const incoming = LarryState.normalizeSite(state.hostSite);
    if (incoming && S.hostSite !== incoming) {
      S.hostSite = incoming;
      if (S.role === 'listener') S.otherSite = incoming !== OWN_SITE ? incoming : null;
    }
  }

  ensureUI();
  renderUI();

  if (previousRole !== S.role) {
    S.remote = null;
    S.away = false;
    S.otherSite = null;
    S.hostSite = null;
    S.lastHostMessageAt = 0;
    S.blockedUntil = 0;
    S.hostSig = '';
    S.hostUri = '';
    S.hostPos = 0;
    S.hostPosAt = 0;
    S.hostPlaying = false;
    S.navigatingUntil = 0;
    if (S.role === 'host') noteHostSite(OWN_SITE);
    if (S.role === 'listener') requestState();
    if (S.role === 'host') queueHostState(200);
  }

  if (S.conflict) {
    S.remote = null;
    S.away = false;
    S.otherSite = null;
    S.lastHostMessageAt = 0;
  }

  if (S.peers > 0 && previousPeers === 0) {
    if (S.role === 'host') sendFullState();
    else requestState();
  }

  refreshMode();

  if (
    S.role === 'listener' &&
    S.remote?.uri &&
    S.remote.uri !== currentUri() &&
    !S.remote.idle
  ) {
    maybeNavigate(S.remote.uri);
  }
}

function teardown() {
  S.remote = null;
  S.away = false;
  S.otherSite = null;
  S.hostSite = null;
  S.lastHostMessageAt = 0;
  S.blockedUntil = 0;
  S.mode = 'none';
  S.hostSig = '';
  S.hostUri = '';
  S.hostPos = 0;
  S.hostPosAt = 0;
  S.hostPlaying = false;
  clearTimeout(S.hostSendTimer);
  clearTimeout(S.toastTimer);
  S.hostSendTimer = 0;
  S.toastTimer = 0;
  if (S.ui) {
    S.ui.root.remove();
    S.ui = null;
  }
}

/* ------------------------------------------------------------ peer traffic -- */

function onPeerMessage(data) {
  if (!data || typeof data !== 'object') return;

  if (data.t === 'request') {
    if (S.role === 'host') sendFullState();
    return;
  }

  if (data.t === 'away' || data.t === 'state') {
    if (data.site) noteHostSite(data.site);
    if (S.role === 'listener') S.lastHostMessageAt = now();
  }

  if (data.t === 'away') {
    if (S.role === 'listener') {
      S.remote = null;
      S.away = !S.otherSite;
      renderUI();
    }
    return;
  }

  if (data.t !== 'state' || S.role !== 'listener' || S.conflict) return;

  // A YouTube or Radio Garden host has nothing in common with a Spotify
  // listener. Remember which site so the pill can explain the mismatch.
  if (S.otherSite) {
    S.remote = null;
    S.away = false;
    renderUI();
    return;
  }

  const remote = {
    uri: typeof data.uri === 'string' ? data.uri : '',
    title: typeof data.title === 'string' ? data.title : '',
    artist: typeof data.artist === 'string' ? data.artist : '',
    pos: Number(data.pos) || 0,
    dur: Number(data.dur) || 0,
    playing: Boolean(data.playing),
    ad: Boolean(data.ad),
    idle: Boolean(data.idle) || !data.uri,
    at: now(), // local receive time: avoids relying on the host's clock
  };
  S.remote = remote;
  S.away = false;
  S.otherSite = null;

  if (!remote.idle && remote.uri && remote.uri !== currentUri()) {
    maybeNavigate(remote.uri);
    renderUI();
    return;
  }

  applyRemote();
  renderUI();
}

/* --------------------------------------------------------------- playback -- */

function maybeNavigate(uri) {
  if (S.role !== 'listener' || !uri) return;
  if (!loggedIn()) return;
  if (currentUri() === uri) return;
  if (pageUri() === uri) {
    startPagePlayback(uri);
    return;
  }
  if (Date.now() < S.navigatingUntil) return;

  S.navigatingUntil = Date.now() + 10_000;
  navigateTo(uri);
}

function headingText() {
  const heading = document.querySelector(
    'main h1, [data-testid="entityTitle"] h1, [data-testid="entityTitle"]',
  );
  return cleanText(heading?.textContent);
}

function navigateTo(uri) {
  const path = uriPath(uri);
  if (!path) return;

  // Change the URL and notify Spotify's client-side router. This keeps the
  // document (and its autoplay permission) alive. Clicking a synthetic <a>
  // makes Spotify fall back to a full page load, which loses that permission.
  const beforeHeading = headingText();
  try {
    history.pushState({}, '', path);
    window.dispatchEvent(new PopStateEvent('popstate', {state: history.state}));
  } catch {
    location.assign(path);
    return;
  }

  setTimeout(() => {
    if (S.role !== 'listener' || !S.remote || S.remote.uri !== uri) return;
    if (pageUri() !== uri) {
      location.assign(path);
      return;
    }
    const afterHeading = headingText();
    const rendered = afterHeading && afterHeading !== beforeHeading;
    if (!rendered) location.assign(path);
  }, 1800);
}

function pagePlayButton() {
  // The sidebar renders a `play-button` for every playlist ("Play Liked
  // Songs", …) before the page's own controls. Prefer the rendered main-view
  // play button, then other exact "Play" buttons (the page header uses one).
  const selectors = [
    'main [data-testid="play-button"][aria-label="Play" i]',
    '[data-testid="main-view-container"] [data-testid="play-button"][aria-label="Play" i]',
    'main button[aria-label="Play" i]',
    '[data-testid="play-button"][aria-label="Play" i]',
  ];
  for (const selector of selectors) {
    for (const button of document.querySelectorAll(selector)) {
      if (button.closest('.la-root') || button.disabled) continue;
      if (typeof button.checkVisibility === 'function' && !button.checkVisibility()) continue;
      return button;
    }
  }
  return null;
}

function startPagePlayback(uri, force = false) {
  if (pageUri() !== uri) return;
  if (!S.remote || S.remote.uri !== uri || !S.remote.playing) return;
  if (!force && Date.now() - S.startAttemptAt < 4000) return;

  S.startAttemptAt = Date.now();
  const button = pagePlayButton();
  if (!button) return;

  S.navigatingUntil = Date.now() + 5000;
  S.lastPressAt = Date.now();
  markApplying(2500);
  button.click();

  setTimeout(() => {
    if (S.remote?.uri !== uri || !S.remote.playing) return;
    if (!isPlaying()) showTapToSync();
    else seekToRemote(uri);
    updatePill();
  }, 1600);
}

function scheduleStartCheck() {
  setTimeout(() => {
    if (S.role !== 'listener' || !S.remote || !S.remote.playing) return;
    if (isPlaying()) {
      S.blockedUntil = 0;
      hideTapToSync();
      return;
    }
    S.blockedUntil = Date.now() + 8000;
    updatePill();
  }, 2600);
}

function pressPlay(force = false) {
  const button = playButton();
  if (!button || button.disabled || isPlaying()) return false;
  if (!force && Date.now() < S.blockedUntil) return false;
  S.lastPressAt = Date.now();
  markApplying(1500);
  button.click();
  scheduleStartCheck();
  return true;
}

function pressPause() {
  const button = playButton();
  if (!button || button.disabled || !isPlaying()) return false;
  if (Date.now() - S.lastPressAt < 800) return false;
  S.lastPressAt = Date.now();
  markApplying(1500);
  button.click();
  return true;
}

function seekTo(fraction) {
  const el = progressBar();
  if (!el) return false;
  const clamped = Math.min(0.999, Math.max(0.001, fraction));
  const input = el.querySelector('input[type="range"]');
  let acted = false;

  markApplying(1500);

  // Strategy 1: drive Spotify's range input the way React expects (native
  // value setter + input/change events).
  if (input && !input.disabled) {
    const min = Number(input.min || 0);
    const max = Number(input.max || 0);
    if (Number.isFinite(max) && max > min) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      const value = Math.round(min + clamped * (max - min));
      if (setter) setter.call(input, String(value));
      else input.value = String(value);
      input.dispatchEvent(new Event('input', {bubbles: true}));
      input.dispatchEvent(new Event('change', {bubbles: true}));
      acted = true;
    }
  }

  // Strategy 2: pointer events on the visible progress bar, at the target x
  // position, which is what Spotify's own slider listens to.
  const barEl = el.querySelector('[data-testid="progress-bar"]') || el;
  const rect = barEl.getBoundingClientRect();
  if (!rect.width) return acted;

  const x = rect.left + clamped * rect.width;
  const y = rect.top + rect.height / 2;
  const base = {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button: 0,
    view: window,
  };
  barEl.dispatchEvent(
    new PointerEvent('pointerdown', {
      ...base,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      buttons: 1,
    }),
  );
  barEl.dispatchEvent(new MouseEvent('mousedown', {...base, buttons: 1}));
  barEl.dispatchEvent(
    new PointerEvent('pointermove', {
      ...base,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      buttons: 1,
    }),
  );
  barEl.dispatchEvent(new MouseEvent('mousemove', {...base, buttons: 1}));
  barEl.dispatchEvent(
    new PointerEvent('pointerup', {
      ...base,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      buttons: 0,
    }),
  );
  barEl.dispatchEvent(new MouseEvent('mouseup', {...base, buttons: 0}));
  barEl.dispatchEvent(new MouseEvent('click', {...base, buttons: 0}));
  return true;
}

function remotePosition(remote) {
  if (!remote) return 0;
  return remote.pos + (remote.playing ? (now() - remote.at) / 1000 : 0);
}

function seekToRemote(uri) {
  const remote = S.remote;
  if (!remote || remote.uri !== uri) return;
  const progress = readProgress();
  const target = remotePosition(remote);
  if (progress.dur > 0 && Math.abs(progress.pos - target) > 5) {
    seekTo(target / progress.dur);
  }
}

function applyRemote() {
  if (S.role !== 'listener' || !S.remote || S.conflict || S.away || S.otherSite) return;
  if (!isFollowing()) return;

  const remote = S.remote;
  if (remote.ad || remote.idle || !remote.uri) return;
  if (!loggedIn()) return;

  if (currentUri() !== remote.uri) {
    if (pageUri() === remote.uri) startPagePlayback(remote.uri);
    else maybeNavigate(remote.uri);
    return;
  }

  if (!remote.playing) {
    if (isPlaying()) {
      if (!isApplying()) pressPause();
    } else if (!isApplying()) {
      seekToRemote(remote.uri);
    }
    return;
  }

  if (!isPlaying()) {
    if (!isApplying()) pressPlay();
    return;
  }

  if (!isApplying()) seekToRemote(remote.uri);
}

function hostTick() {
  if (S.role !== 'host' || S.conflict) return;
  const snapshot = hostSnapshot();
  const signature = [
    snapshot.uri,
    snapshot.playing,
    snapshot.ad,
    snapshot.idle,
  ].join('|');

  // Seeks don't change play state, so compare the reported position with where
  // the previous snapshot should have reached. A jump means the host sought.
  let jumped = false;
  if (snapshot.uri && snapshot.uri === S.hostUri && S.hostPosAt) {
    const elapsed = snapshot.playing && S.hostPlaying ? (snapshot.at - S.hostPosAt) / 1000 : 0;
    const expected = S.hostPos + elapsed;
    if (Math.abs(snapshot.pos - expected) > 2.5) jumped = true;
  }
  S.hostUri = snapshot.uri;
  S.hostPos = snapshot.pos;
  S.hostPosAt = snapshot.at;
  S.hostPlaying = snapshot.playing;

  if (signature !== S.hostSig || jumped) {
    S.hostSig = signature;
    queueHostState(60);
  }
  updatePill();
}

function listenerTick() {
  const mode = refreshMode();
  if (S.role !== 'listener' || !S.remote || S.conflict || S.away || S.otherSite) return;
  if (mode !== LarryState.MODE.FOLLOWING) {
    updatePill();
    return;
  }

  const remote = S.remote;
  if (remote.ad || remote.idle || !remote.uri) {
    updatePill();
    return;
  }
  if (!loggedIn()) {
    updatePill();
    return;
  }

  if (currentUri() !== remote.uri) {
    if (isApplying()) return;
    if (pageUri() === remote.uri) startPagePlayback(remote.uri);
    else maybeNavigate(remote.uri);
    return;
  }

  if (!remote.playing) {
    if (isPlaying()) {
      if (!isApplying() && pressPause()) toast('The host has playback paused');
    } else if (!isApplying()) {
      seekToRemote(remote.uri);
    }
    return;
  }

  if (!isPlaying() && !isApplying()) {
    markApplying(1500);
    pressPlay();
    return;
  }

  if (isPlaying() && !isApplying()) {
    seekToRemote(remote.uri);
  }

  updatePill();
}

/* --------------------------------------------------------------------- UI -- */

function ensureUI() {
  if (S.ui) return;
  const root = document.createElement('div');
  root.className = 'la-root la-site-sp';
  root.innerHTML = `
    <div class="la-toast" role="status"></div>
    <button class="la-sync" type="button" hidden>Tap to start Spotify</button>
    <div class="la-pill">
      <img class="la-mascot" src="${chrome.runtime.getURL('assets/mascot.webp')}" alt="" />
      <span class="la-dot" aria-hidden="true"></span>
      <span class="la-label">Jamming Larrys</span>
      <button class="la-leave" type="button" title="Leave the room">Leave</button>
    </div>
  `;
  document.documentElement.appendChild(root);

  const ui = {
    root,
    toastEl: root.querySelector('.la-toast'),
    syncBtn: root.querySelector('.la-sync'),
    label: root.querySelector('.la-label'),
    pill: root.querySelector('.la-pill'),
    leaveBtn: root.querySelector('.la-leave'),
  };

  ui.leaveBtn.addEventListener('click', () => {
    post({type: 'stop'});
  });

  ui.syncBtn.addEventListener('click', () => {
    ui.syncBtn.hidden = true;
    S.blockedUntil = 0;
    S.lastPressAt = 0;
    S.startAttemptAt = 0;
    S.navigatingUntil = 0;
    markApplying(2500);
    if (S.remote && S.remote.uri && pageUri() === S.remote.uri && currentUri() !== S.remote.uri) {
      startPagePlayback(S.remote.uri, true);
    } else {
      pressPlay(true);
      if (S.remote?.uri) setTimeout(() => seekToRemote(S.remote.uri), 1200);
    }
  });

  // Autoplay needs a real gesture. Any click on the page counts; start the
  // host's track on the first one instead of requiring the tap button.
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (
        event.target?.closest?.(
          '.la-root, [data-testid="now-playing-bar"], [data-testid="control-button-playpause"], ' +
            '[data-testid="play-button"], button[aria-label="Play" i], ' +
            'button[aria-label="Pause" i], a[href^="/track/"], a[href^="/episode/"]',
        )
      ) {
        return;
      }
      if (S.role !== 'listener' || !S.remote || S.conflict || S.away || S.otherSite) return;
      if (!isFollowing()) return;
      if (!S.remote.playing || S.remote.ad || S.remote.idle) return;
      if (!loggedIn() || isPlaying() || isApplying()) return;
      S.blockedUntil = 0;
      S.lastPressAt = 0;
      S.navigatingUntil = 0;
      markApplying(3000);
      if (pageUri() === S.remote.uri && currentUri() !== S.remote.uri) {
        S.startAttemptAt = 0;
        startPagePlayback(S.remote.uri, true);
      } else {
        pressPlay(true);
      }
    },
    true,
  );

  S.ui = ui;
  renderUI();
}

function renderUI() {
  updatePill();
}

function updatePill() {
  const ui = S.ui;
  if (!ui) return;

  if (!S.role) {
    ui.root.remove();
    S.ui = null;
    S.mode = 'none';
    return;
  }

  const remote = S.remote;
  const mode = listenerMode();
  S.mode = mode;

  let hostNote = '';
  if (S.role === 'host') {
    if (!loggedIn()) hostNote = 'Hosting · log in to Spotify';
    else if (!currentUri()) hostNote = 'Hosting · open a track';
    else if (isAd()) hostNote = 'Hosting · ad break';
  }

  let listenerNote = '';
  if (S.role === 'listener' && remote) {
    if (!loggedIn()) listenerNote = 'Listening · log in to Spotify';
    else if (remote.ad) listenerNote = 'Listening · host is in an ad';
    else if (remote.idle) listenerNote = 'Listening · host has nothing playing';
  }

  const line = LarryState.describeStatus({
    surface: 'sp',
    site: SITE,
    role: S.role,
    status: S.status,
    peers: S.peers,
    mode,
    remotePaused: Boolean(remote && !remote.playing),
    message: S.message,
    conflict: S.conflict,
    hostHasContent: true,
    hostSite: S.otherSite || S.hostSite,
    hostNote,
    listenerNote,
  });
  ui.label.textContent = line.text;
  ui.pill.dataset.tone = line.tone;

  const localNeedsPlay =
    S.role === 'listener' &&
    Boolean(remote) &&
    !remote.ad &&
    !remote.idle &&
    remote.playing &&
    loggedIn() &&
    !isPlaying() &&
    (pageUri() === remote.uri || currentUri() === remote.uri);
  const offerTap = LarryState.shouldOfferTap({
    role: S.role,
    mode,
    remote: remote ? {paused: !remote.playing} : null,
    localNeedsPlay,
    attemptInFlight: Date.now() - S.lastPressAt <= 900,
    now: Date.now(),
  });
  if (offerTap) showTapToSync();
  else hideTapToSync();
}

function toast(message) {
  if (!S.ui) return;
  if (Date.now() - S.lastToastAt < 2500) return;
  S.lastToastAt = Date.now();
  const el = S.ui.toastEl;
  el.textContent = message;
  el.classList.add('is-visible');
  clearTimeout(S.toastTimer);
  S.toastTimer = setTimeout(() => el.classList.remove('is-visible'), 2600);
}

function showTapToSync() {
  if (S.ui) S.ui.syncBtn.hidden = false;
}

function hideTapToSync() {
  if (S.ui) S.ui.syncBtn.hidden = true;
}

/* --------------------------------------------------------------- lifecycle -- */

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.target !== 'page') return;

  if (msg.type === 'session') {
    applySession(msg.state);
  } else if (msg.type === 'peer') {
    onPeerMessage(msg.data);
  } else if (msg.type === 'peer-joined') {
    if (S.role === 'host') sendFullState();
    else if (S.role === 'listener') {
      S.requestAt = 0;
      requestState();
    }
  } else if (msg.type === 'peer-left') {
    updatePill();
  }
});

setInterval(hostTick, 700);
setInterval(listenerTick, 700);

setInterval(() => {
  if (S.role === 'host' && !S.conflict && S.peers > 0) sendFullState();
}, 2000);

// Keeps a Firefox background event page awake while this tab is in a room.
setInterval(() => {
  if (!S.role) return;
  post({type: 'ping'}).catch(() => {});
}, 15_000);

let lastHref = location.href;
setInterval(() => {
  if (location.href === lastHref) return;
  lastHref = location.href;
  S.navigatingUntil = 0;
  updatePill();
}, 500);

window.addEventListener('popstate', () => {
  S.navigatingUntil = 0;
  updatePill();
});

window.addEventListener('pagehide', () => {
  if (S.role === 'host') send({t: 'away', site: SITE});
});

post({type: 'hello'})
  .then((response) => {
    if (response?.ok) applySession(response.state);
  })
  .catch(() => {});
