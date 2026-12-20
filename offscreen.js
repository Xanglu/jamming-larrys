'use strict';

// Chrome adapter for the shared engine. This document exists only because
// Chrome MV3 service workers cannot create RTCPeerConnection objects. The
// engine itself lives in engine.js so Firefox can run it in its background page.

const engine = globalThis.LAEngine;
let generation = 0;

function post(msg) {
  chrome.runtime.sendMessage({target: 'bg', generation, ...msg}).catch(() => {});
}

engine.on('status', (state) => post({type: 'offscreen-status', ...state}));
engine.on('peer', ({data}) => post({type: 'peer-message', data}));
engine.on('peerJoined', () => post({type: 'peer-joined'}));
engine.on('peerLeft', () => post({type: 'peer-left'}));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  if (msg.type === 'join') {
    generation = Number(msg.generation) || 0;
    engine
      .join(msg)
      .then(() => sendResponse({ok: true}))
      .catch((error) => sendResponse({ok: false, error: String(error)}));
    return true;
  }

  if (msg.type === 'leave') {
    engine
      .leave()
      .then(() => {
        generation = 0;
        sendResponse({ok: true});
      })
      .catch(() => sendResponse({ok: true}));
    return true;
  }

  if (msg.type === 'broadcast') {
    engine
      .send(msg.data)
      .then((ok) => sendResponse({ok}))
      .catch(() => sendResponse({ok: false}));
    return true;
  }

  return false;
});

/* ------------------------------------------------------------- keep alive -- */

// Chrome tears offscreen documents down after ~30s of inactivity unless they
// are playing audio. A silent 1s loop keeps the WebRTC connection open for the
// whole listening session, and the periodic ping keeps the service worker from
// dropping its routing state.
const keepAlive = document.getElementById('keepalive');
if (keepAlive) {
  const tryPlay = () => keepAlive.play().catch(() => setTimeout(tryPlay, 1000));
  tryPlay();
}

setInterval(() => post({type: 'offscreen-ping'}), 20_000);
