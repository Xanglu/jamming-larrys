'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MODE,
  STALE_AFTER_MS,
  isStale,
  normalizeSite,
  siteLabel,
  deriveListenerMode,
  describeStatus,
  shouldOfferTap,
} = require('../state.js');

test('sites normalize and label YouTube, Radio Garden and Spotify', () => {
  assert.equal(normalizeSite('yt'), 'yt');
  assert.equal(normalizeSite('rg'), 'rg');
  assert.equal(normalizeSite('sp'), 'sp');
  assert.equal(normalizeSite('youtube'), 'yt');
  assert.equal(normalizeSite('radio-garden'), 'rg');
  assert.equal(normalizeSite('spotify'), 'sp');
  assert.equal(normalizeSite('other'), null);
  assert.equal(siteLabel('yt'), 'YouTube');
  assert.equal(siteLabel('rg'), 'Radio Garden');
  assert.equal(siteLabel('sp'), 'Spotify');
  assert.equal(siteLabel('other'), 'another site');
});

test('deriveListenerMode follows the listener lifecycle', () => {
  const base = {role: 'listener', peers: 1, lastMessageAt: 1000, now: 2000};
  assert.equal(deriveListenerMode({...base, role: null}), MODE.NONE);
  assert.equal(deriveListenerMode({...base, role: 'host'}), MODE.HOST);
  assert.equal(deriveListenerMode({...base, conflict: true}), MODE.CONFLICT);
  assert.equal(deriveListenerMode({...base, peers: 0}), MODE.WAITING);
  assert.equal(deriveListenerMode({...base, remote: {paused: false}}), MODE.FOLLOWING);
  assert.equal(deriveListenerMode({...base, remote: null}), MODE.SYNCING);
});

test('away and other-site outrank a missing remote', () => {
  const base = {role: 'listener', peers: 1, remote: null, lastMessageAt: 1000, now: 2000};
  assert.equal(deriveListenerMode({...base, away: true}), MODE.AWAY);
  assert.equal(deriveListenerMode({...base, otherSite: true}), MODE.OTHER_SITE);
  assert.equal(
    deriveListenerMode({...base, otherSite: true, remote: {paused: false}}),
    MODE.OTHER_SITE,
  );
});

test('silence decays every listener mode to stale', () => {
  const base = {
    role: 'listener',
    peers: 1,
    remote: {paused: false},
    lastMessageAt: 1000,
    now: 1000 + STALE_AFTER_MS + 1,
  };
  assert.equal(deriveListenerMode(base), MODE.STALE);
  assert.equal(deriveListenerMode({...base, away: true}), MODE.STALE);
  assert.equal(deriveListenerMode({...base, otherSite: true}), MODE.STALE);
});

test('isStale ignores a clock that has never seen a message', () => {
  assert.equal(isStale(0, 100_000), false);
  assert.equal(isStale(1, 1 + STALE_AFTER_MS), false);
  assert.equal(isStale(1, 2 + STALE_AFTER_MS), true);
});

test('conflict wins over a connection error on every surface', () => {
  for (const surface of ['popup', 'yt', 'rg', 'sp']) {
    const line = describeStatus({
      surface,
      role: 'listener',
      status: 'error',
      message: 'Direct connection failed.',
      conflict: true,
    });
    assert.equal(line.tone, 'error');
    assert.match(line.text, /Both of you are listeners/);
  }
});

test('page status covers connecting, reviving, away, other-site, stale, and notes', () => {
  const yt = {surface: 'yt', site: 'yt', role: 'listener', status: 'connected', peers: 1};
  assert.equal(describeStatus({...yt, status: 'connecting'}).text, 'Listening · connecting…');
  assert.equal(describeStatus({...yt, status: 'reviving'}).text, 'Listening · reconnecting…');
  assert.equal(describeStatus({...yt, mode: MODE.AWAY}).text, 'Host left the video');
  assert.equal(
    describeStatus({...yt, surface: 'rg', site: 'rg', mode: MODE.AWAY}).text,
    'Host left the radio',
  );
  assert.equal(
    describeStatus({...yt, surface: 'sp', site: 'sp', mode: MODE.AWAY}).text,
    'Host left Spotify',
  );
  assert.equal(
    describeStatus({...yt, mode: MODE.OTHER_SITE, hostSite: 'rg'}).text,
    'Host is on Radio Garden',
  );
  assert.equal(
    describeStatus({...yt, surface: 'sp', site: 'sp', mode: MODE.OTHER_SITE, hostSite: 'yt'}).text,
    'Host is on YouTube',
  );
  assert.equal(describeStatus({...yt, mode: MODE.STALE}).text, 'Reconnecting to host…');
  assert.equal(describeStatus({...yt, mode: MODE.SYNCING}).text, 'Listening · syncing…');
  assert.equal(
    describeStatus({...yt, surface: 'sp', site: 'sp', mode: MODE.FOLLOWING, listenerNote: 'Listening · host is in an ad'}).text,
    'Listening · host is in an ad',
  );
  assert.equal(
    describeStatus({...yt, mode: MODE.FOLLOWING, remotePaused: true}).text,
    'Listening · host paused',
  );
  assert.equal(describeStatus({...yt, mode: MODE.FOLLOWING}).text, 'Listening · in sync');
});

test('host status reports missing page content and Spotify notes', () => {
  const yt = {surface: 'yt', site: 'yt', role: 'host', status: 'connected'};
  assert.equal(describeStatus({...yt, hostHasContent: false}).text, 'Hosting · open a video');
  assert.equal(
    describeStatus({...yt, surface: 'rg', site: 'rg', hostHasContent: false}).text,
    'Hosting · open a station',
  );
  assert.equal(
    describeStatus({...yt, surface: 'sp', site: 'sp', hostHasContent: false}).text,
    'Hosting · open a track',
  );
  assert.equal(
    describeStatus({...yt, surface: 'sp', site: 'sp', hostNote: 'Hosting · ad break'}).text,
    'Hosting · ad break',
  );
  assert.equal(describeStatus({...yt, status: 'reviving'}).text, 'Hosting · reconnecting…');
  assert.equal(describeStatus({...yt, peers: 1}).text, 'Hosting · 1 listener');
  assert.equal(describeStatus({...yt, peers: 2}).text, 'Hosting · 2 listeners');
  assert.equal(describeStatus({...yt, peers: 0}).text, 'Hosting · waiting for listener');
});

test('popup status names the host site', () => {
  assert.equal(
    describeStatus({surface: 'popup', role: 'host', status: 'connected', peers: 1}).text,
    'Listener connected',
  );
  assert.equal(
    describeStatus({surface: 'popup', role: 'host', status: 'connected', peers: 1, hostSite: 'yt'}).text,
    'Hosting on YouTube · Listener connected',
  );
  assert.equal(
    describeStatus({surface: 'popup', role: 'host', status: 'connected', peers: 0, hostSite: 'sp'}).text,
    'Hosting on Spotify · waiting for someone to join…',
  );
  assert.equal(
    describeStatus({surface: 'popup', role: 'host', status: 'connecting', hostSite: 'yt'}).text,
    'Connecting to the relay network…',
  );
  assert.equal(
    describeStatus({surface: 'popup', role: 'host', status: 'reviving', hostSite: 'yt'}).text,
    'Reconnecting…',
  );

  const listener = {surface: 'popup', role: 'listener', status: 'connected', peers: 1};
  assert.equal(describeStatus(listener).text, 'Connected to the host');
  assert.equal(
    describeStatus({...listener, hostSite: 'yt'}).text,
    'Connected to the host · YouTube',
  );
  assert.equal(
    describeStatus({...listener, hostSite: 'rg'}).text,
    'Connected to the host · Radio Garden',
  );
  assert.equal(
    describeStatus({...listener, hostSite: 'sp'}).text,
    'Connected to the host · Spotify',
  );
  assert.equal(
    describeStatus({...listener, peers: 0, hostSite: 'sp'}).text,
    'Waiting for the host · Spotify',
  );
  assert.equal(
    describeStatus({...listener, peers: 0}).text,
    'Waiting for the host…',
  );
});

test('tap gate requires a live, playing, following host', () => {
  const base = {
    role: 'listener',
    mode: MODE.FOLLOWING,
    remote: {paused: false},
    localNeedsPlay: true,
    now: 10_000,
  };
  assert.equal(shouldOfferTap(base), true);
  assert.equal(shouldOfferTap({...base, mode: MODE.AWAY}), false);
  assert.equal(shouldOfferTap({...base, mode: MODE.STALE}), false);
  assert.equal(shouldOfferTap({...base, mode: MODE.CONFLICT}), false);
  assert.equal(shouldOfferTap({...base, mode: MODE.OTHER_SITE}), false);
  assert.equal(shouldOfferTap({...base, remote: {paused: true}}), false);
  assert.equal(shouldOfferTap({...base, localNeedsPlay: false}), false);
  assert.equal(shouldOfferTap({...base, attemptInFlight: true}), false);
  assert.equal(shouldOfferTap({...base, blocked: true}), true);
  assert.equal(shouldOfferTap({...base, lastAttemptAt: 9_500, retryAfter: 700}), false);
  assert.equal(shouldOfferTap({...base, lastAttemptAt: 9_000, retryAfter: 700}), true);
});
