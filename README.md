# Jamming Larrys — YouTube, Radio Garden & Spotify

A Chrome and Firefox extension that keeps two people on the same YouTube video,
tuned to the same live Radio Garden station, or on the same Spotify track — with
one person in control. No accounts of our own, no server of your own: the two
browsers find each other through public relays and then talk directly over an
encrypted WebRTC data channel.

```
Host browser  ──┐                        ┌── Listener browser
                │   public relay (Nostr) │
                │   used only for the    │
                │   initial handshake    │
                └────────┬───────────────┘
                         │
                direct WebRTC data channel
       (play / pause / seek / rate / video id / station / track)
```

Playback state never passes through a third party. The relay only exchanges the
WebRTC session descriptions needed to open the peer-to-peer channel.

## Install (unpacked)

### Chrome (or Edge / Brave)

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.
4. Pin the extension if you want quick access.

Chrome 121 or newer is required (offscreen documents + `chrome.runtime.getContexts`).

### Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `manifest.json` in this folder.

Firefox 128 or newer is required. Firefox loads unpacked extensions temporarily:
the add-on stays installed until Firefox restarts. Load it again after a restart
(or use a signed build for a permanent install). The extension needs no build
step, so you can edit the files and click **Reload** in `about:debugging` (or the
reload button in `chrome://extensions`) to pick up changes.

## Use

1. The host opens a YouTube video, tunes a Radio Garden station, or starts a
   track on Spotify's web player (`open.spotify.com`), clicks the extension
   icon, then **Host**. A six-character room code appears.
2. The listener clicks the extension icon, then **Listen**, and enters that code.
3. When the pill says **in sync**, the host's play, pause, seek, speed, video,
   station and track changes are mirrored automatically. The pill sits in the
   bottom-left on YouTube, the top-left on Radio Garden, and in the bottom-left
   just above the now-playing bar on Spotify.

The listener cannot fight the host's playback: pausing, seeking, changing the
speed, picking another radio station, or playing a different video or track is
reverted (with a small toast), and the listener snaps back to the host's
playback.

Notes:

- Both people should use the same site: YouTube for video sync, Radio Garden for
  radio, or Spotify for music. A listener on another site sees **Host is on …**
  instead of trying to sync. The listener's tab can be in the background.
- **Spotify:** both people must be signed in at `open.spotify.com`, and the host
  must play music in the browser's web player tab — the desktop app, mobile app
  and Spotify Connect devices are invisible to the extension. Spotify Free works,
  but free-tier ads are served separately to each account and are not synced;
  while an ad is detected the pill shows an ad break, syncing pauses, and the
  listener snaps back to the host's position when music resumes.
- Keep the browser running while in a room; the popup shows the live status. On
  Firefox the background event page is kept alive while a room is active, and
  the extension rejoins automatically if Firefox suspends it and later revives it.
- If the listener's browser blocks autoplay, a **Tap to resume playback** button
  (YouTube), **Tap to start the radio** button (Radio Garden) or **Tap to start
  Spotify** button (Spotify) appears on the page. Clicking anywhere on the page
  also starts playback.
- The room code is the only secret. Anyone with the code and the extension can
  join, so share it privately.

## How it works

| Piece | Responsibility |
| --- | --- |
| `popup.html/js/css` | Create/join a room, show connection state and the host's site, copy the invite. |
| `state.js` | Shared, dependency-free state selectors used by the popup and all three page scripts: listener lifecycle, stale-host detection, status wording, site labels and the tap-to-resume gate. Unit-tested with `npm test`. |
| `background.js` | Message router. Runs as a Chrome MV3 service worker or a Firefox MV3 background event page. Routes messages between the popup, content scripts and the sync engine, serializes state and lifecycle transitions (start/stop/revive), keeps a watchdog alarm alive, records the host's site for the popup, and revives the room if the browser tears the engine down. |
| `engine.js` | Shared WebRTC engine (Trystero/Nostr discovery + `RTCPeerConnection`) used by Chrome's offscreen document and directly by Firefox's background page. Guards overlapping joins, retries missing peer hellos, and ignores callbacks from superseded rooms. |
| `compat.js` | Small shim that points `chrome` at the promise-based `browser` namespace where needed, so the same scripts run in both browsers. |
| `offscreen.html/js` | Chrome only. Owns the WebRTC connection through `engine.js`, because MV3 service workers cannot use `RTCPeerConnection` (reasons: `WEB_RTC`, `AUDIO_PLAYBACK`). Tags engine messages with the session generation so stale callbacks are ignored. |
| `content.js/css` | Runs on `youtube.com`. Reads the host's `<video>` element, applies the listener's state, corrects drift, enforces host control, renders the status pill, and reports stale/reconnecting and cross-site states. |
| `content-radio.js/css` | Runs on `radio.garden`. Mirrors the tuned station and play/pause, snaps the listener back to the host's station, renders the same status pill, and cancels pending navigation/retry timers when the session changes. Station changes go through the station list or Radio Garden's Search page to keep playback running. |
| `content-spotify.js/css` | Runs on `open.spotify.com`. Reads the web player's now-playing bar and progress slider, clicks its play/pause controls, navigates to the host's track/episode in place, corrects drift, and reports stale/reconnecting and cross-site states. No Spotify API or OAuth. |
| `rg-bridge.js` | Runs in the page's own world on `radio.garden` (`"world": "MAIN"`). Radio Garden plays through a detached `new Audio()`, invisible to content scripts, so this bridge captures that element and relays its state over `postMessage`. |
| `vendor/trystero.bundle.js` | Bundled [Trystero](https://github.com/dmotz/trystero) (Nostr strategy) for serverless peer discovery. |

Sync details:

- The host sends a full state snapshot on play/pause/seek/rate changes and every
  2 seconds as a heartbeat. The listener treats 10 seconds without a snapshot as
  stale, shows **Reconnecting to host…**, stops correcting playback until the
  next snapshot arrives, and resumes following automatically.
- Each host snapshot names its site (`yt`, `rg` or `sp`). Pages report the host's
  site to the background so the popup can show **Connected to the host · …** or
  **Hosting on …**, and a listener whose tab is on another site is told where the
  host is.
- The listener stores the host's position with a local monotonic timestamp, so
  clock skew between machines does not matter.
- Corrections: below 0.15 s drift nothing happens; up to 1.2 s the playback rate
  is nudged ±5% to catch up; beyond that it seeks.
- Video changes are broadcast as a YouTube video id; the listener navigates to
  it. When the host leaves the watch page, listeners are released from control.
- Radio Garden is live, so its state is the tuned station plus play/pause — there
  is no position to exchange. The station path (`/listen/<slug>/<id>`) is read
  from the channel metadata the site requests when it tunes, which also covers
  playback started from the globe without a URL change. A station change sends
  the listener to that page; a pause resumes at the live edge.
- Spotify's state is the current track or episode URI, play/pause, position and
  duration, read from the web player's DOM. The host sends state when the track
  or play state changes, when a seek is detected, and every 2 seconds. The
  listener navigates to the track page through Spotify's client-side router
  (keeping the page and its playback permission alive), presses play/pause, and
  seeks when it drifts more than 5 seconds from the host. Ads and idle states
  are not applied; sync resumes when music comes back.

## Develop

```sh
npm install         # trystero + esbuild
npm run build       # rebuild vendor/trystero.bundle.js
npm run icons       # regenerate icons/ and keepalive.wav (Python + Pillow)
npm run check       # syntax-check the extension scripts
npm test            # unit-test the shared state selectors
npm run pack        # build Chrome, Firefox and combined packages
```

The extension itself has no build step for day-to-day edits: reload it from
`chrome://extensions` (Chrome) or `about:debugging` (Firefox) after changing a
file. `vendor/trystero.bundle.js` is already checked in, so `npm run build` is
only needed when updating Trystero.

### Sharing it

`npm run pack` builds browser-specific packages from the runtime files:

- `dist/chrome/jamming-larrys/` and `dist/jamming-larrys-v<version>-chrome.zip` —
  unpacked and zipped Chrome builds.
- `dist/firefox/jamming-larrys/` and `dist/jamming-larrys-v<version>-firefox.xpi` —
  unpacked and packaged Firefox builds.
- `dist/jamming-larrys-v<version>.zip` — a combined share bundle with a
  top-level `jamming-larrys/` folder for either browser.

To install a build:

- **Chrome:** open `chrome://extensions`, turn on **Developer mode**, click
  **Load unpacked**, and select `dist/chrome/jamming-larrys` (or unzip the
  Chrome zip and select that folder).
- **Firefox:** open `about:debugging#/runtime/this-firefox`, click **Load
  Temporary Add-on…**, and select `dist/firefox/jamming-larrys/manifest.json`
  (or the packaged `.xpi`). This lasts until Firefox restarts unless the build
  is signed.

The folder must stay where it is, because the browser loads the extension from
it on every start.

Unpacked installs get a different extension ID on every machine, but room codes
still interoperate: peers agree on the fixed `APP_ID` in `engine.js`, not on the
extension ID.

### Project files

`node_modules/`, `src/` and `scripts/` are development-only. Loading the folder
unpacked ignores them.

## Limitations

- Public Nostr relays are used for discovery. They are generally reliable but
  can be slow or blocked on restrictive networks.
- Direct connections rely on STUN. Two users behind symmetric NATs or strict
  corporate firewalls may need a TURN server; add one under `rtcConfig.iceServers`
  in `engine.js` if that comes up.
- Only regular `youtube.com/watch` videos are synced (not Shorts, live streams
  or YouTube Music).
- The listener follows the host's video. Browsing away from `/watch` is allowed;
  visiting another video snaps back.
- Radio Garden stations are live streams: they cannot be seeked, and resuming
  after a pause joins the broadcast at the live edge.
- On Radio Garden, station changes go through the page's own station list or
  its Search page, which keeps playback running. If neither finds the station,
  the listener's tab reloads to it and browsers may require one click before
  audio starts.
- Spotify sync drives the `open.spotify.com` web player through its DOM (the
  now-playing bar, play/pause button, progress slider and track links) rather
  than the official Spotify Web API or OAuth. Spotify can change that markup at
  any time and break sync. Both people must be signed in and using the web
  player in a browser tab; the desktop app, mobile app, Spotify Connect devices
  and local files cannot be controlled or observed.
- Spotify Free ads are served per account, at different times, and are not
  mirrored. While an ad is detected on the host, the listener stops applying
  state; when music resumes, the listener snaps back to the host's track and
  position. A listener's own ad break can temporarily interrupt sync too.
- The listener's own queue, shuffle and repeat settings are not changed; only
  the current track, play/pause and playback position are mirrored. Spotify
  podcasts use the same track mechanics but are less tested than music tracks.
- Spotify track changes route the listener to the track page in place. If
  Spotify falls back to a full page load or the browser blocks autoplay, the
  **Tap to start Spotify** button (or a click anywhere on the page) starts
  playback.

## Troubleshooting

- **Stuck on “Connecting…”** — relays may be unreachable. Try another network
  or reload the extension.
- **“Role conflict”** — both people chose the same role. One should leave and
  rejoin with the other role.
- **“Reconnecting to host…”** — the host's page has not sent a snapshot for 10
  seconds. Keep the host tab open and away from sleep; following resumes when
  the next heartbeat arrives.
- **Connected but not syncing** — make sure both tabs are on the same site
  (`youtube.com/watch`, a `radio.garden` page with a station playing, or
  `open.spotify.com`), that the host has pressed play at least once, and for
  Spotify that both people are signed in and the host is playing in the browser
  tab rather than the desktop app.
- **Spotify pill says “log in to Spotify”** — sign in at `open.spotify.com` in
  that browser, then reload the tab.
- **Spotify stops following track changes** — Spotify may have changed its web
  player markup. Reload the page; if it still fails, the extension's selectors
  need updating.
- **Audio blocked on the listener** — click **Tap to resume playback** on
  YouTube, **Tap to start the radio** on Radio Garden, or **Tap to start
  Spotify**, or click anywhere on the page.
- **Firefox room went quiet after sleeping** — reopen the extension popup to
  wake the background page and trigger a rejoin.

## Credits

The mascot is the [JAMMING emote](https://7tv.app/emotes/01HQPADS580002TBKNPGQGFJKC)
by [Gordon_Ramzes](https://7tv.app/users/01G47W3C98000563NYE7GT9QCG) on 7TV.
It ships as `assets/mascot.webp` and appears in the popup header and the in-page
pill.

The toolbar and `chrome://extensions` icon uses a LINE sticker of a dog in
sunglasses with a music note, saved as `assets/icon-art.webp` and composited onto
the dark tile by `npm run icons`.

## Testing with Chrome DevTools MCP

`opencode.json` configures [Chrome DevTools for agents](https://developer.chrome.com/docs/extensions/ai/build-with-ai)
with `--categoryExtensions --autoConnect`. The server runs through Windows
`cmd.exe` so it can attach to the Windows Chrome instance, while OpenCode itself
runs in WSL.

One-time per browser session: open `chrome://inspect/#remote-debugging`, enable
**Allow remote debugging for this browser instance**, and approve Chrome's
dialog. Then the MCP can install/reload the extension and inspect its popup,
service worker and target pages.
