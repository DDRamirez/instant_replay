# CLAUDE.md

Project notes for Claude Code sessions working on this repo. User-facing docs are in `README.md`.

## What this is

**Serve Replay**: a delayed instant-replay PWA for tennis serve practice. A phone on a tripod (`#camera`) streams video to a tablet (`#viewer`), which plays it back N seconds late. `#solo` does both on one device.

- Plain static site: **no build step, no package.json, no dependencies to install, no automated tests.**
- Files: `index.html` (all three screens), `app.js` (all logic), `style.css`, `sw.js` (service worker), `manifest.webmanifest`, `icons/`, `vendor/qrcode.js`.
- External runtime dependency: PeerJS 1.5.4 loaded from `unpkg.com` in `index.html`, plus the free public PeerJS server (used only for code pairing).
- Vendored: `vendor/qrcode.js` is qrcode-generator 2.0.4 (MIT, Kazuhiko Arase), copied unmodified from npm `dist/qrcode.js`. It defines the global `qrcode()`. Don't edit it; replace it wholesale to upgrade.
- License: GPL v3.

## Architecture (app.js)

- `ChunkRecorder`: `MediaRecorder` producing 250 ms WebM chunks (`TIMESLICE_MS`).
- `ChunkSender`: splits each chunk into 64 KB pieces and queues them on the WebRTC data channel with backpressure. If the backlog exceeds `MAX_BACKLOG` (24 MB), the camera restarts the stream.
- `DelayPlayer`: Media Source Extensions player. Modes are `idle`, `buffering`, `sync` and `review`. In `sync` it holds the lag by nudging `playbackRate` ±8%. It trims the buffer to about 60 s, and aggressively on `QuotaExceededError`.
- QR pairing section: `packSdp` / `unpackSdp`, `DirectConn`, `drawQr`, `QrScanner`. `DirectConn` wraps a raw `RTCPeerConnection` and mimics the parts of PeerJS's `DataConnection` the app uses (`on('open'|'close'|'error')`, `close()`, `open`, `dataChannel`), so `Camera.attach` and `Viewer.wire` treat both link types the same.
- `Check` (`#check`): connection check. It reports local candidates, a same-page WebRTC loopback, a STUN srflx candidate and PeerJS server reachability, as a copyable report. `iceSummary(pc)` gives the one-line ICE account shown in pairing failure messages.
- `Camera` / `Viewer`: the mode controllers. `route()` picks one from `location.hash`, and **any hash change reloads the page** on purpose, so cameras, peers and buffers are released.
- Persistent settings live in `localStorage` under the `sr.` prefix (`camCode`, `lastCode`, `delay`, `camQuality`, `camFacing`, `soloFacing`).

### Wire protocol (camera ↔ viewer)

These messages go over the PeerJS data channel (`serialization: 'raw'`):

| Direction | Message | Meaning |
|---|---|---|
| viewer → camera | `{type:'hello', mimes:[...]}` | Viewer's playable MIME types; camera (re)starts recording |
| viewer → camera | `{type:'restart'}` | Viewer lost sync; camera restarts recording |
| camera → viewer | `{type:'start', mime}` | New stream; viewer resets its `DelayPlayer` |
| camera → viewer | `{type:'chunk', bytes}` then binary pieces | One recorder chunk, reassembled by byte count |

### Pairing

Two ways, and both end in the same data channel and the same protocol:

- **Code (PeerJS):** the camera registers `ID_PREFIX + code` on the PeerJS cloud server, and the viewer dials it. This needs internet on both devices, and the viewer auto-redials.
- **QR (`DirectConn`, no server):** the camera shows an offer QR, the viewer scans it with its rear camera and shows an answer QR, and the camera reads that through `#camPreview`.
  - Payload: `SR1|o/a|sid|ufrag|pwd|fingerprint(b64)|ip,port;…`. `unpackSdp` rebuilds a data-channel-only SDP from it.
  - Negotiated data channel (`id: 0`), no ICE servers, host candidates only.
  - `sid` ties an answer to its offer, and the camera ignores answers for other offers.
  - QR links don't auto-reconnect: the user pairs again.
  - Chrome hides local IPs behind `.local` mDNS names unless the page has camera permission. Both sides hold camera permission during QR pairing, which is why the viewer keeps its scan camera open until its answer is gathered.
  - Scanning uses the built-in `BarcodeDetector` (Chrome on Android). There's no fallback decoder.
  - If you change the payload format, bump `QR_TAG`.

**Compatibility rules:**
- Camera and viewer must be running compatible code. If you change the protocol, bump `ID_PREFIX` in `app.js` (`serve-replay-v1-`) so old and new versions don't pair with each other.
- Bumping `ID_PREFIX` doesn't invalidate stored codes. They simply re-register under the new prefix.
- Don't change `CODE_CHARS` / `CODE_LEN` casually: the stored `sr.camCode` / `sr.lastCode` values would stop being valid.

### Service worker

- `sw.js` is **network-first**, with a cache fallback, so deploys reach devices on the next online load without a cache bump.
- **If you add or rename a shell file, add it to `SHELL` in `sw.js`**, or it won't work offline.
- Bump `CACHE` (`serve-replay-v1`) only when you need old caches deleted, for example after removing files.
- Note: `icons/icon-512-maskable.png` is not in `SHELL` today. `vendor/qrcode.js` is in it, so QR pairing works offline.

## Deploy (GitHub Pages)

There's nothing to build: the repo root *is* the site.

1. Merge to `main`.
2. GitHub Pages serves `main` / root (Settings → Pages → Deploy from a branch → `main` / `/ (root)`).
   - Expected URL: `https://ddramirez.github.io/instant_replay/`. I couldn't confirm from here that Pages is enabled for this repo; check the repo settings.
   - The README's example uses a repo named `serve-replay`. This repo is `instant_replay`.
3. Wait for the Pages build to finish (Actions tab → "pages build and deployment").
4. On each device, reload the app once while online. The network-first service worker picks up the new files.

HTTPS is required for camera access. Pages provides it, and `localhost` also counts as secure.

All paths are relative (`./`), so the site works from a subpath. Keep it that way: no root-absolute `/` URLs.

## Local development

```bash
python3 -m http.server 8000   # from the repo root
# open http://localhost:8000/#solo
```

- `localhost` is a secure context, so the camera works in a desktop browser.
- To test on a phone or tablet over the LAN you need HTTPS: use the deployed Pages URL or an HTTPS tunnel.
- Code pairing needs internet access to `unpkg.com` and the PeerJS cloud server. QR pairing doesn't.
- Headless QR pairing test: desktop Linux Chromium has no `BarcodeDetector`, so stub it with `context.addInitScript` to return `window.__qr`. Decode `#camQrCanvas` / `#viewQrCanvas` with `jsqr` + `pngjs` (install them in a scratch dir, not the repo) and feed each payload to the other page. Use two browser contexts with `grantPermissions(['camera'])`: without it, candidates are `.local` names. Success means the viewer's `#lagBadge` shows "…s behind".
- Quick syntax checks (no linter is configured):
  ```bash
  node --check app.js && node --check sw.js
  python3 -c "import json; json.load(open('manifest.webmanifest'))"
  ```
- Headless smoke test of Solo mode: Playwright Chromium with `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream`, opening `/#solo`. After about 12 s, `#lagBadge` should read roughly "10.0s behind". This works without PeerJS.

## Testing checklist

There are no automated tests. Before merging anything that touches `app.js`, `sw.js` or `index.html`, work through the items that apply.

**Basics**
- [ ] `node --check app.js` and `node --check sw.js` pass. The manifest parses as JSON.
- [ ] Home screen loads with no console errors, and all three choices navigate.

**Solo (`#solo`): desktop or one device**
- [ ] Camera permission prompt appears, and the live PiP shows top-right (mirrored for the front camera).
- [ ] "Building delay… N / 10s" counts up, then the badge shows about "10.0s behind" and holds steady.
- [ ] Delay slider (3–20 s): raising it re-buffers, and lowering it jumps. The value persists across reloads.
- [ ] Freeze, tap-video-to-freeze, Replay 5s, ◀ Frame / Frame ▶, Speed (½× → ¼× → 1×), Back to delay.
- [ ] Keyboard: Space, ← / →, R, Enter.
- [ ] Leave it running for 2+ minutes: the lag stays stable, and memory stays flat (buffer trimming works).

**Camera + Viewer (two real devices, ideally phone hotspot + tablet)**
- [ ] Camera shows a 5-letter code, and the same code survives a reload.
- [ ] Reloading the camera shows "Code still registered from last time, retrying…", then it recovers. **New code** works.
- [ ] Viewer connects with the code and reconnects automatically to the last code on reopen.
- [ ] Wrong code gives "Camera XXXXX not found…".
- [ ] **QR pair** on the hotspot with cellular data off: phone QR → tablet Scan QR → tablet QR → phone reads it, and the stream starts. Both panels close.
- [ ] QR pair Cancel on either side leaves the app usable. Pairing again works. A stale tablet answer QR is ignored by a new phone offer.
- [ ] After a QR link drops, the camera shows "Viewer left: tap QR pair…" and the viewer shows "Lost the camera: tap Scan QR…". Neither side tries to auto-redial.
- [ ] Each quality (720p30 / 720p60 / 1080p30) streams. Changing quality or flipping the camera mid-stream restarts the stream cleanly on the viewer.
- [ ] Dim screen keeps recording, and tapping wakes it. The screen doesn't sleep (Wake Lock).
- [ ] Kill the viewer, then reopen it: the camera shows "Viewer left…" and streaming resumes on reconnect.
- [ ] Move the camera out of Wi-Fi range or pause it: the viewer shows "No new video from camera…", then "Lost the camera, reconnecting…", and recovers.
- [ ] ⛶ fullscreen plus landscape lock on the tablet.

**PWA**
- [ ] Add to Home screen works, it opens fullscreen, and the long-press shortcuts (Camera / Viewer) open the right mode.
- [ ] After a deploy, one online reload shows the new version.
- [ ] Offline reload still opens the app shell (pairing won't work offline).

**Target browsers:** Chrome on Android (Pixel camera, Android tablet viewer). iOS Safari is not a target: MSE and WebM recording support there is limited.

## Conventions

- Keep it dependency-free and build-free: vanilla JS, no bundler, no framework.
- `app.js` is organized by `// ---- section` banners (config, helpers, recorder, sender, delay player, camera, viewer, routing). Add code in the matching section.
- Tunables live at the top of `app.js` under `config`.
- Bump `APP_VERSION` in `app.js` on every user-visible change. It shows on Home and in the check report, so we can tell which build a device is running.
- User-visible status strings double as troubleshooting docs. If you change one, update the README's Troubleshooting section to match.
