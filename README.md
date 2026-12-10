# Serve Replay

Delayed instant replay for tennis serve practice. The Pixel on the tripod films, and the tablet plays everything back about 10 seconds late. Hit a serve, walk back, and watch it.

## Modes

| Mode | Device | What it does |
|---|---|---|
| **Camera** (`#camera`) | Phone on tripod | Records and streams to the viewer. Shows a 5-letter pairing code. |
| **Viewer** (`#viewer`) | Tablet | Enter the code. Builds the delay buffer and plays it back with replay controls. |
| **Solo** (`#solo`) | One device | Front camera + delay on the same screen. Handy for testing at home. |

There are two ways to pair Camera and Viewer: the **5-letter code** (needs internet on both devices for the handshake) or **QR pair** (no internet or pairing server at all).

## Deploy (GitHub Pages)

1. Create a repo (e.g. `serve-replay`), add these files, and push.
2. Repo **Settings → Pages → Deploy from a branch → `main` / root**.
3. Open `https://<you>.github.io/serve-replay/` in Chrome on both devices.
4. Optional: Chrome menu → **Add to Home screen** on each device. It opens fullscreen, and long-pressing the icon gives Camera / Viewer shortcuts.

HTTPS is required for camera access, and GitHub Pages provides it.

## At the court

1. Pixel: turn on the **hotspot**. Tablet: join it.
2. Pixel: open the app → **Camera**. Note the code (it stays the same between sessions).
3. Tablet: open the app → **Viewer** → enter the code → **Connect**. After the first time, it reconnects to the last code automatically.
4. If the code won't connect, use **QR pairing** instead (below).
5. Wait for "Building delay… 10 / 10s", then go serve.
6. On the phone, tap **Dim screen** to save battery (it keeps recording). Tap the black screen to wake it.

### QR pairing (no internet needed)

1. Both devices on the same Wi-Fi (the phone's hotspot is fine, signal or not).
2. Phone: **Camera** → **QR pair**. A QR code appears.
3. Tablet: **Viewer** → **Scan QR**, and aim the tablet's camera at the phone's screen.
4. The tablet then shows its own QR code. Hold the tablet's screen in front of the phone's (tripod) camera, about 30–50 cm away, until it connects.

QR pairing works once per session: if either app is closed or reloaded, pair again. It needs Chrome on Android, which can read QR codes.

## Viewer controls

- **Delay slider**: 3–20 s. Set it so the replay starts as you turn around at the baseline.
- **Freeze**: pause on the current frame. Tapping the video also freezes it, and tapping again returns to the delay.
- **Replay 5s**: jump back 5 s and play slowly.
- **◀ Frame / Frame ▶**: step frame by frame (for checking toss and contact).
- **Speed**: replay speed, cycling ½× → ¼× → 1×.
- **Back to delay**: return to the normal delayed feed.
- **⛶**: fullscreen and lock to landscape.
- PC keyboard: Space = freeze/play, ← / → = frame, R = replay, Enter = back to delay.

## How it works

- **Pairing**: [PeerJS](https://peerjs.com/) uses its free public server only for the handshake (over the phone's cell data). After that, the video goes directly between the devices over the hotspot.
- **QR pairing**: the two QR codes carry the WebRTC offer and answer (squeezed to about 100–150 characters), so no server is involved. QR codes are drawn with a bundled copy of [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT) and read with Chrome's built-in `BarcodeDetector`.
- **Video**: the phone records 250 ms WebM chunks with `MediaRecorder` and sends them over a reliable WebRTC data channel. Because the replay is delayed anyway, this beats a live video call: no quality drops on a weak link, and the tablet doesn't re-encode anything.
- **Delay**: the tablet appends chunks into a `<video>` through Media Source Extensions. It keeps the playhead `delay` seconds behind the newest data, nudging the playback speed ±8% to hold the lag steady. Video older than about a minute is trimmed so memory stays flat.

## Troubleshooting

**Start with the connection check**: Home → **Connection check** (`#check`). Run it on both devices while they're on the same network, then tap **Copy report**. It shows:
1. the local addresses each device offers,
2. whether WebRTC works at all on the device (loopback),
3. whether there's an internet path, and
4. whether the pairing server answers.

When pairing times out, the failure message also lists the addresses each side tried. The app version is shown on the Home screen.

- **"Camera … not found"**: the phone isn't on the Camera screen, or the code is mistyped.
- **Code pairing never connects**: use **QR pair** instead.
- **QR pair: "Couldn't connect"**: make sure the tablet is joined to the phone's hotspot (or both are on the same Wi-Fi), then pair again.
- **"This browser can't read QR codes"**: QR pairing needs Chrome on Android.
- **"Code still registered from last time"**: the old session takes a few seconds to expire after a reload, and it retries automatically. If it doesn't clear, tap **New code**.
- **"Link too slow: restarted stream"**: drop to 720p · 30fps, or move the tablet closer to the phone.
- **Phone gets hot**: camera, encoding and hotspot together are a heavy load. Shade the phone and use 720p30.

## Ideas for later

- Live / delayed side-by-side view
- Save a clip of the current replay (feed into the match tagger)
- Draw on a frozen frame (contact height, toss line)
- Auto-replay a serve after a sound or motion cue
