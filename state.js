'use strict';

// Shared, dependency-free state helpers for every runtime context.
//
// The extension has four kinds of state that were previously inferred from
// flags in each script: the session lifecycle, the peer transport, the remote
// playback snapshot, and the local playback gate. These functions model the
// parts that must agree between the popup and the three page UIs.

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.LarryState = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MODE = Object.freeze({
    NONE: 'none',
    HOST: 'host',
    CONFLICT: 'conflict',
    WAITING: 'waiting',
    SYNCING: 'syncing',
    FOLLOWING: 'following',
    AWAY: 'away',
    OTHER_SITE: 'other-site',
    STALE: 'stale',
  });

  const SITE_LABELS = Object.freeze({
    yt: 'YouTube',
    rg: 'Radio Garden',
    sp: 'Spotify',
  });

  // The host sends a full snapshot every 2s. Allow five missed heartbeats
  // before declaring the remote state stale.
  const STALE_AFTER_MS = 10_000;

  function isStale(at, now, maxAge = STALE_AFTER_MS) {
    return Number.isFinite(at) && at > 0 && now - at > maxAge;
  }

  function normalizeSite(site) {
    if (site === 'rg' || site === 'radio-garden' || site === 'radio garden') return 'rg';
    if (site === 'yt' || site === 'youtube') return 'yt';
    if (site === 'sp' || site === 'spotify') return 'sp';
    return null;
  }

  function siteLabel(site) {
    const id = normalizeSite(site);
    return id ? SITE_LABELS[id] : 'another site';
  }

  function conflictText(role) {
    if (role === 'host') {
      return 'Both of you are hosts — one should rejoin as a listener';
    }
    if (role === 'listener') {
      return 'Both of you are listeners — one should rejoin as a host';
    }
    return 'Role conflict';
  }

  // One state machine for "what should the listener be doing right now?".
  // `lastMessageAt` is updated by any state or away message from the host, so
  // silence after an away message also decays to reconnecting.
  function deriveListenerMode({
    role,
    peers = 0,
    conflict = false,
    remote = null,
    away = false,
    otherSite = false,
    lastMessageAt = 0,
    now = 0,
    staleAfter = STALE_AFTER_MS,
  }) {
    if (!role) return MODE.NONE;
    if (conflict) return MODE.CONFLICT;
    if (role === 'host') return MODE.HOST;
    if (!peers) return MODE.WAITING;
    if (isStale(lastMessageAt, now, staleAfter)) return MODE.STALE;
    if (otherSite) return MODE.OTHER_SITE;
    if (away) return MODE.AWAY;
    if (!remote) return MODE.SYNCING;
    return MODE.FOLLOWING;
  }

  // Single status precedence used by the popup and the in-page pills.
  // Pages pass their derived mode; the popup only has the session snapshot.
  function describeStatus({
    surface = 'popup',
    site = 'yt',
    role = null,
    status = 'idle',
    peers = 0,
    mode = MODE.NONE,
    remotePaused = false,
    message = '',
    conflict = false,
    hostHasContent = true,
    hostSite = null,
    hostNote = '',
    listenerNote = '',
  }) {
    const hostSiteId = normalizeSite(hostSite);
    const hostLabel = hostSiteId ? SITE_LABELS[hostSiteId] : '';
    const pageSurface = surface !== 'popup';

    if (conflict) {
      return {text: conflictText(role), tone: 'error', mode};
    }
    if (status === 'error') {
      return {text: message || 'Connection error', tone: 'error', mode};
    }
    if (status === 'connecting') {
      return {
        text: pageSurface
          ? `${role === 'host' ? 'Hosting' : 'Listening'} · connecting…`
          : 'Connecting to the relay network…',
        tone: 'wait',
        mode,
      };
    }
    if (status === 'reviving') {
      return {
        text: pageSurface
          ? `${role === 'host' ? 'Hosting' : 'Listening'} · reconnecting…`
          : 'Reconnecting…',
        tone: 'wait',
        mode,
      };
    }
    if (!role) return {text: '', tone: 'idle', mode};

    if (role === 'host') {
      if (!pageSurface) {
        const peerText = peers === 1 ? 'Listener connected' : `${peers} listeners connected`;
        if (peers > 0) {
          return {
            text: hostLabel ? `Hosting on ${hostLabel} · ${peerText}` : peerText,
            tone: 'live',
            mode,
          };
        }
        return {
          text: hostLabel
            ? `Hosting on ${hostLabel} · waiting for someone to join…`
            : 'Waiting for someone to join…',
          tone: 'wait',
          mode,
        };
      }
      if (hostNote) return {text: hostNote, tone: 'wait', mode};
      if (!hostHasContent) {
        const text =
          site === 'rg'
            ? 'Hosting · open a station'
            : site === 'sp'
              ? 'Hosting · open a track'
              : 'Hosting · open a video';
        return {text, tone: 'wait', mode};
      }
      if (peers > 0) {
        return {
          text: `Hosting · ${peers === 1 ? '1 listener' : `${peers} listeners`}`,
          tone: 'live',
          mode,
        };
      }
      return {text: 'Hosting · waiting for listener', tone: 'wait', mode};
    }

    // Listener.
    if (!pageSurface) {
      if (peers > 0) {
        return {
          text: hostLabel ? `Connected to the host · ${hostLabel}` : 'Connected to the host',
          tone: 'live',
          mode,
        };
      }
      return {
        text: hostLabel ? `Waiting for the host · ${hostLabel}` : 'Waiting for the host…',
        tone: 'wait',
        mode,
      };
    }

    if (mode === MODE.OTHER_SITE) {
      const label = hostLabel || 'another site';
      return {text: `Host is on ${label}`, tone: 'wait', mode};
    }
    if (mode === MODE.AWAY) {
      const text =
        site === 'rg'
          ? 'Host left the radio'
          : site === 'sp'
            ? 'Host left Spotify'
            : 'Host left the video';
      return {text, tone: 'wait', mode};
    }
    if (mode === MODE.STALE) {
      return {text: 'Reconnecting to host…', tone: 'wait', mode};
    }
    if (listenerNote) return {text: listenerNote, tone: 'wait', mode};
    if (mode === MODE.FOLLOWING) {
      return {
        text: remotePaused ? 'Listening · host paused' : 'Listening · in sync',
        tone: 'live',
        mode,
      };
    }
    if (peers > 0) return {text: 'Listening · syncing…', tone: 'wait', mode};
    return {text: 'Listening · waiting for host', tone: 'wait', mode};
  }

  // The tap-to-resume affordance is itself a state machine. It is only legal
  // while following a live, playing host, and never during conflict/away/stale.
  function shouldOfferTap({
    role = null,
    mode = MODE.NONE,
    remote = null,
    localNeedsPlay = false,
    blocked = false,
    attemptInFlight = false,
    lastAttemptAt = 0,
    retryAfter = 700,
    now = 0,
  }) {
    if (role !== 'listener' || !remote || remote.paused || !localNeedsPlay) {
      return false;
    }
    if (mode !== MODE.FOLLOWING) return false;
    if (blocked) return true;
    if (attemptInFlight) return false;
    if (lastAttemptAt && now - lastAttemptAt < retryAfter) return false;
    return true;
  }

  return {
    MODE,
    STALE_AFTER_MS,
    SITE_LABELS,
    isStale,
    conflictText,
    normalizeSite,
    siteLabel,
    deriveListenerMode,
    describeStatus,
    shouldOfferTap,
  };
});
