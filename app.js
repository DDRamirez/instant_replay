'use strict';
/*
 * Serve Replay: delayed instant replay for tennis practice.
 *
 * Modes (picked by URL hash):
 *   #camera  phone on the tripod. Records video and streams it to the viewer.
 *   #viewer  tablet. Receives the stream, buffers it, plays it N seconds late.
 *   #solo    one device does both (front camera + delay on the same screen).
 *
 * How the video travels:
 *   The phone records 250 ms WebM chunks with MediaRecorder and sends them over a
 *   WebRTC data channel (PeerJS does the pairing through its free public server).
 *   The tablet feeds the chunks into a <video> through Media Source Extensions
 *   and keeps the playhead `delay` seconds behind the newest data. Because the
 *   replay is delayed anyway, a reliable data channel is a better fit than a
 *   live WebRTC video track: no quality drops, and the tablet doesn't re-encode.
 */

// ---------------------------------------------------------------- config
const APP_VERSION = '2026-12-10c';                     // shown on Home and in the connection check
const ID_PREFIX = 'serve-replay-v1-';                  // namespace on the PeerJS server
const CODE_CHARS = 'ACDEFGHJKMNPQRTUVWXY34679';        // no look-alikes (0/O, 1/I, 5/S…)
const CODE_LEN = 5;
const MIME_CANDIDATES = [                              // first one both sides support wins
  'video/webm;codecs=vp8',
  'video/webm;codecs=vp9',
  'video/webm;codecs=h264',
  'video/webm',
];
const QUALITIES = {
  '720p30':  { w: 1280, h: 720,  fps: 30, bps: 4e6 },
  '720p60':  { w: 1280, h: 720,  fps: 60, bps: 6e6 },
  '1080p30': { w: 1920, h: 1080, fps: 30, bps: 8e6 },
};
const TIMESLICE_MS = 250;           // MediaRecorder chunk length
const PIECE = 64 * 1024;            // data-channel message size
const MAX_BACKLOG = 24 * 1024 * 1024; // restart stream if the link falls this far behind
const FRAME = 1 / 30;

// ---------------------------------------------------------------- helpers
const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem('sr.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('sr.' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};
function newCode() {
  const a = new Uint32Array(CODE_LEN);
  crypto.getRandomValues(a);
  return Array.from(a, (n) => CODE_CHARS[n % CODE_CHARS.length]).join('');
}
function setStatus(el, text, level = '') {
  el.textContent = text;
  el.className = 'status' + (level ? ' ' + level : '');
}
function recorderMimes() {
  return window.MediaRecorder ? MIME_CANDIDATES.filter((m) => MediaRecorder.isTypeSupported(m)) : [];
}
function playerMimes() {
  return window.MediaSource ? MIME_CANDIDATES.filter((m) => MediaSource.isTypeSupported(m)) : [];
}
function openCamera(facing, qualityKey) {
  const q = QUALITIES[qualityKey] || QUALITIES['720p30'];
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: facing },
      width: { ideal: q.w },
      height: { ideal: q.h },
      frameRate: { ideal: q.fps },
    },
  });
}
function dataChannel(conn) {
  return conn.dataChannel || conn._dc; // PeerJS exposes the raw RTCDataChannel
}

// Keep the screen on (camera stops if the phone screen sleeps).
const Wake = {
  want: false, lock: null,
  async on() {
    this.want = true;
    try { this.lock = await navigator.wakeLock?.request('screen'); } catch { /* not allowed right now */ }
  },
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Wake.want) Wake.on();
});

// ---------------------------------------------------------------- recorder
/** Wraps MediaRecorder; calls onChunk(ArrayBuffer) in order. */
class ChunkRecorder {
  constructor(stream, mime, bps, onChunk) {
    this.stopped = false;
    this.chain = Promise.resolve();
    const opts = {
      mimeType: mime,
      videoBitsPerSecond: bps,
      // Frequent keyframes keep seeking and buffer trimming clean. Ignored by browsers that don't know it.
      videoKeyFrameIntervalDuration: 1000,
    };
    this.rec = new MediaRecorder(stream, opts);
    this.rec.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      const blob = e.data;
      this.chain = this.chain
        .then(() => blob.arrayBuffer())
        .then((buf) => { if (!this.stopped) onChunk(buf); })
        .catch((err) => console.warn('chunk read failed', err));
    };
    this.rec.start(TIMESLICE_MS);
  }
  stop() {
    this.stopped = true;
    try { if (this.rec.state !== 'inactive') this.rec.stop(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- sender
/** Queues text + binary messages onto a data channel without overflowing it. */
class ChunkSender {
  constructor(dc) {
    this.dc = dc;
    this.q = [];
    this.pending = 0;
    this.dead = false;
    this.sentBytes = 0;
    dc.bufferedAmountLowThreshold = 1 << 20;
    this.onLow = () => this.pump();
    dc.addEventListener('bufferedamountlow', this.onLow);
    this.timer = setInterval(() => this.pump(), 200);
  }
  sendText(s) { this.q.push(s); this.pump(); }
  sendBinary(buf) {
    this.q.push(JSON.stringify({ type: 'chunk', bytes: buf.byteLength }));
    for (let o = 0; o < buf.byteLength; o += PIECE) {
      const piece = buf.slice(o, o + PIECE);
      this.q.push(piece);
      this.pending += piece.byteLength;
    }
    this.pump();
  }
  pump() {
    const dc = this.dc;
    while (!this.dead && this.q.length && dc.readyState === 'open' && dc.bufferedAmount < (4 << 20)) {
      const item = this.q.shift();
      if (typeof item !== 'string') { this.pending -= item.byteLength; this.sentBytes += item.byteLength; }
      try { dc.send(item); } catch (e) { console.warn('send failed', e); this.close(); }
    }
  }
  get backlog() { return this.pending + (this.dc.bufferedAmount || 0); }
  close() {
    this.dead = true;
    this.q = [];
    clearInterval(this.timer);
    this.dc.removeEventListener('bufferedamountlow', this.onLow);
  }
}

// ---------------------------------------------------------------- QR pairing (no server)
/*
 * Serverless pairing for when the PeerJS server can't be reached or can't connect
 * the devices. The camera shows its WebRTC offer as a QR code; the tablet scans it
 * and shows its answer as a QR code; the camera reads that through its own lens.
 * Nothing goes over the internet, so it works on a hotspot with no signal. No STUN
 * server is used: both devices are on the same Wi-Fi, so local addresses suffice.
 *
 * A full SDP is too long for a QR code that scans easily off a screen, so only the
 * fields that differ per session are packed, and the SDP is rebuilt on the other side:
 *   SR1|<o|a>|<session id>|<ice-ufrag>|<ice-pwd>|<sha-256 fingerprint, base64>|<ip,port;ip,port…>
 */
const QR_TAG = 'SR1';
const GATHER_MS = 3000;       // stop waiting for local addresses after this
const QR_CONNECT_MS = 15000;  // give up on a scanned pairing after this

function packSdp(kind, sid, sdp) {
  const get = (re) => (sdp.match(re) || [])[1];
  const ufrag = get(/a=ice-ufrag:(\S+)/);
  const pwd = get(/a=ice-pwd:(\S+)/);
  const fp = get(/a=fingerprint:sha-256 (\S+)/i);
  if (!ufrag || !pwd || !fp) throw new Error('unexpected connection description');
  const fpB64 = btoa(String.fromCharCode(...fp.split(':').map((h) => parseInt(h, 16))));
  const cands = new Set();
  for (const m of sdp.matchAll(/a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host/gi)) cands.add(m[1] + ',' + m[2]);
  if (!cands.size) throw new Error('no network: join the hotspot first');
  return [QR_TAG, kind, sid, ufrag, pwd, fpB64, [...cands].slice(0, 8).join(';')].join('|');
}

function unpackSdp(text) {
  const p = String(text).split('|');
  if (p.length !== 7 || p[0] !== QR_TAG || !['o', 'a'].includes(p[1])) return null;
  const [, kind, sid, ufrag, pwd, fpB64, cands] = p;
  let fp;
  try { fp = Array.from(atob(fpB64), (c) => c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()).join(':'); } catch { return null; }
  const lines = [
    'v=0', `o=- ${Date.now()} 2 IN IP4 127.0.0.1`, 's=-', 't=0 0',
    'a=group:BUNDLE 0', 'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${ufrag}`, `a=ice-pwd:${pwd}`, `a=fingerprint:sha-256 ${fp}`,
    `a=setup:${kind === 'o' ? 'actpass' : 'active'}`,
    'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144',
  ];
  cands.split(';').filter(Boolean).forEach((c, i) => {
    const [ip, port] = c.split(',');
    lines.push(`a=candidate:${i + 1} 1 udp ${2122260223 - i} ${ip} ${port} typ host generation 0`);
  });
  return { kind, sid, desc: { type: kind === 'o' ? 'offer' : 'answer', sdp: lines.join('\r\n') + '\r\n' } };
}

/** A direct WebRTC link with the bits of PeerJS's DataConnection that this app uses. */
class DirectConn {
  constructor() {
    this.handlers = {};
    this.open = false;
    this.closed = false;
    this.pc = new RTCPeerConnection({ iceServers: [] });
    // Negotiated channel: both sides create it with the same id, no extra handshake.
    this.dataChannel = this.pc.createDataChannel('video', { negotiated: true, id: 0, ordered: true });
    this.dataChannel.binaryType = 'arraybuffer';
    this.dataChannel.onopen = () => { this.open = true; clearInterval(this.snapT); this.emit('open'); };
    this.dataChannel.onclose = () => this.finish();
    this.pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(this.pc.connectionState)) this.finish();
    };
    // Keep the most informative stats snapshot: Chrome drops failed paths from stats later.
    this.history = ['new'];
    this.pc.oniceconnectionstatechange = () => {
      this.history.push(this.pc.iceConnectionState);
      this.snapshot();
    };
    this.snapT = setInterval(() => this.snapshot(), 3000);
  }
  async snapshot() {
    if (this.closed) return;
    const text = await iceSummary(this.pc, this.history);
    const paths = (text.match(/ → /g) || []).length;
    if (paths >= (this.bestPaths || 0)) { this.bestPaths = paths; this.bestSummary = text; }
  }
  /** Details for a failure message, taken before close() wipes the stats. */
  async report() {
    await this.snapshot();
    return this.bestSummary || iceSummary(this.pc, this.history);
  }
  on(ev, fn) { (this.handlers[ev] ||= []).push(fn); }
  emit(ev) { (this.handlers[ev] || []).forEach((fn) => fn()); }
  finish() {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.emit('close');
  }
  close() {
    clearInterval(this.snapT);
    try { this.dataChannel.close(); this.pc.close(); } catch { /* ignore */ }
    this.finish();
  }
  gathered() {
    const pc = this.pc;
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { if (pc.iceGatheringState === 'complete') resolve(); };
      pc.addEventListener('icegatheringstatechange', done);
      setTimeout(resolve, GATHER_MS);
    });
  }
  async makeOffer(sid) {
    await this.pc.setLocalDescription(await this.pc.createOffer());
    await this.gathered();
    return packSdp('o', sid, this.pc.localDescription.sdp);
  }
  async acceptOffer(offer) {
    await this.pc.setRemoteDescription(offer.desc);
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await this.gathered();
    return packSdp('a', offer.sid, this.pc.localDescription.sdp);
  }
  acceptAnswer(answer) { return this.pc.setRemoteDescription(answer.desc); }
}

function drawQr(canvas, text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 4;
  const px = 8;
  const size = (n + quiet * 2) * px;
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, size, size);
  g.fillStyle = '#000';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + quiet) * px, (r + quiet) * px, px, px);
  }
  canvas.hidden = false;
}

function canScanQr() { return 'BarcodeDetector' in window; }

/** Polls a <video> for QR codes. onText(text) returns true to stop. */
class QrScanner {
  constructor(video, onText) {
    this.video = video;
    this.onText = onText;
    this.stopped = false;
    this.detector = new BarcodeDetector({ formats: ['qr_code'] });
    this.loop();
  }
  async loop() {
    while (!this.stopped) {
      try {
        if (this.video.readyState >= 2) {
          for (const code of await this.detector.detect(this.video)) {
            if (!this.stopped && this.onText(code.rawValue)) { this.stop(); return; }
          }
        }
      } catch { /* frame not ready */ }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  stop() { this.stopped = true; }
}

/**
 * Account of what ICE tried, for failure messages and the connection check:
 * the state history, then each path with its checks in both directions, so a
 * one-way block (this side's checks unanswered, the other side's arriving) shows.
 */
async function iceSummary(pc, history) {
  if (!pc) return 'no connection object';
  const head = `ICE ${history?.length ? history.join('→') : pc.iceConnectionState} · link ${pc.connectionState}`;
  const lines = [head];
  try {
    const stats = await pc.getStats();
    const byId = new Map();
    stats.forEach((st) => byId.set(st.id, st));
    const cand = (id) => {
      const c = byId.get(id);
      return c ? `${c.address || c.ip || '?'}${c.candidateType && c.candidateType !== 'host' ? ' ' + c.candidateType : ''}` : '?';
    };
    const pairs = [];
    let dtls = '';
    stats.forEach((st) => {
      if (st.type === 'transport' && st.dtlsState) dtls = st.dtlsState;
      if (st.type !== 'candidate-pair') return;
      pairs.push(`${cand(st.localCandidateId)} → ${cand(st.remoteCandidateId)}: ${st.state}, ` +
        `sent ${st.requestsSent ?? 0} checks, ${st.responsesReceived ?? 0} answered; ` +
        `got ${st.requestsReceived ?? 0} checks, ${st.responsesSent ?? 0} answered`);
    });
    if (dtls) lines[0] += ` · DTLS ${dtls}`;
    if (!pairs.length) {
      const loc = [];
      const rem = [];
      stats.forEach((st) => {
        if (st.type === 'local-candidate') loc.push(cand(st.id));
        if (st.type === 'remote-candidate') rem.push(cand(st.id));
      });
      lines.push(`no paths · this device: ${loc.join(', ') || 'none'} · other: ${rem.join(', ') || 'none'}`);
    }
    lines.push(...pairs.slice(0, 8));
  } catch { /* stats unavailable */ }
  return lines.join('\n');
}

function setQrMsg(el, text, level = '') {
  el.textContent = text;
  el.className = 'qrmsg' + (level ? ' ' + level : '');
}

// ---------------------------------------------------------------- delay player
/**
 * Plays appended WebM chunks `delay` seconds behind the newest data.
 * mode: 'idle' | 'buffering' | 'sync' (following live minus delay) | 'review' (paused / replaying)
 */
class DelayPlayer {
  constructor(video, hooks = {}) {
    this.video = video;
    this.hooks = hooks;
    this.delay = store.get('delay', 10);
    this.reviewRate = 0.5;
    this.mode = 'idle';
    this.queue = [];
    this.ms = null;
    this.sb = null;
    this.lastChunkAt = 0;
    setInterval(() => this.tick(), 250);
  }

  reset(mime) {
    this.teardown();
    this.mime = mime;
    this.mode = 'buffering';
    this.expectedSpan = 0;
    const ms = new MediaSource();
    this.ms = ms;
    const url = URL.createObjectURL(ms);
    this.video.src = url;
    ms.addEventListener('sourceopen', () => {
      URL.revokeObjectURL(url);
      if (this.ms !== ms) return;
      try {
        this.sb = ms.addSourceBuffer(mime);
        this.sb.mode = 'sequence';
      } catch (e) {
        this.hooks.onError?.(`This device can't play ${mime}`);
        return;
      }
      this.sb.addEventListener('updateend', () => this.onUpdateEnd());
      this.pump();
    }, { once: true });
  }

  teardown() {
    this.queue = [];
    this.sb = null;
    if (this.ms) { try { if (this.ms.readyState === 'open') this.ms.endOfStream(); } catch { /* ignore */ } }
    this.ms = null;
    this.mode = 'idle';
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
  }

  push(buf) {
    this.lastChunkAt = performance.now();
    this.queue.push(buf);
    this.pump();
  }

  range() {
    const b = this.sb?.buffered;
    if (!b || !b.length) return null;
    return { start: b.start(0), end: b.end(b.length - 1) };
  }

  pump() {
    const sb = this.sb;
    if (!sb || sb.updating) return;
    if (this.queue.length) {
      try {
        sb.appendBuffer(this.queue[0]);
        this.queue.shift();
      } catch (e) {
        if (e.name === 'QuotaExceededError') {
          if (!this.trim(true)) this.queue.shift(); // nothing left to free: drop it
        } else {
          console.warn('appendBuffer failed', e);
          this.queue = [];
          this.hooks.onNeedRestart?.('playback error');
        }
      }
      return;
    }
    this.trim(false);
  }

  onUpdateEnd() {
    if (this.trimming) {
      this.trimming = false;
      // Removing data in MSE also drops frames up to the next keyframe. If the
      // encoder makes keyframes rarely, a trim can wipe the buffer; ask for a fresh stream.
      const r = this.range();
      if (this.mode !== 'buffering' && (!r || r.end - r.start < Math.min(this.delay, this.expectedSpan) - 1)) {
        this.hooks.onNeedRestart?.('buffer trim lost data');
        return;
      }
    }
    this.pump();
  }

  /** Free old video. Normal: keep ~1 min. Aggressive (out of memory): keep just enough. */
  trim(aggressive) {
    const r = this.range();
    if (!r || !this.sb || this.sb.updating) return false;
    const keep = aggressive ? Math.max(this.delay + 8, 20) : Math.max(60, this.delay + 40);
    const cut = Math.min(r.end - keep, this.video.currentTime - 3);
    if (cut - r.start < (aggressive ? 0.5 : 5)) return false;
    this.expectedSpan = r.end - cut;
    this.trimming = true;
    this.sb.remove(r.start, cut);
    return true;
  }

  tick() {
    const v = this.video;
    const r = this.range();
    if (!r || this.mode === 'idle') { this.hooks.onTick?.(null); return; }
    const live = r.end;
    const have = live - r.start;

    if (this.mode === 'buffering') {
      if (have >= this.delay + 0.25) {
        this.mode = 'sync';
        v.playbackRate = 1;
        v.currentTime = live - this.delay;
        v.play().catch(() => {});
      }
      this.hooks.onTick?.({ mode: 'buffering', have: Math.min(have, this.delay), delay: this.delay });
      return;
    }

    if (this.mode === 'sync') {
      if (have < this.delay - 0.5) {            // delay raised beyond what's buffered: wait
        this.mode = 'buffering';
        v.pause();
        return;
      }
      const err = (live - v.currentTime) - this.delay;
      if (Math.abs(err) > 1 || v.paused) {
        v.playbackRate = 1;
        v.currentTime = Math.max(r.start, live - this.delay);
        if (v.paused) v.play().catch(() => {});
      } else {
        // Nudge the speed slightly to hold the lag steady without visible jumps.
        v.playbackRate = err > 0.12 ? 1.08 : err < -0.12 ? 0.92 : 1;
      }
    } else if (this.mode === 'review' && live - v.currentTime > 120) {
      this.resume();                              // don't let a forgotten pause eat memory
    }

    this.hooks.onTick?.({
      mode: this.mode,
      lag: live - v.currentTime,
      paused: v.paused,
      stale: performance.now() - this.lastChunkAt > 3000,
    });
  }

  get ready() { return this.mode === 'sync' || this.mode === 'review'; }

  setDelay(d) { this.delay = d; store.set('delay', d); }

  freezeToggle() {
    if (!this.ready) return;
    const v = this.video;
    if (this.mode === 'sync') { this.mode = 'review'; v.pause(); return; }
    if (v.paused) { v.playbackRate = this.reviewRate; v.play().catch(() => {}); } else v.pause();
  }

  replay(sec = 5) {
    if (!this.ready) return;
    const r = this.range();
    const v = this.video;
    this.mode = 'review';
    v.currentTime = Math.max(r.start, v.currentTime - sec);
    v.playbackRate = this.reviewRate;
    v.play().catch(() => {});
  }

  step(dir) {
    if (!this.ready) return;
    const r = this.range();
    const v = this.video;
    this.mode = 'review';
    v.pause();
    v.currentTime = Math.min(r.end - 0.05, Math.max(r.start, v.currentTime + dir * FRAME));
  }

  cycleSpeed() {
    const rates = [1, 0.5, 0.25];
    this.reviewRate = rates[(rates.indexOf(this.reviewRate) + 1) % rates.length];
    if (this.mode === 'review') this.video.playbackRate = this.reviewRate;
    return this.reviewRate;
  }

  resume() {
    if (!this.ready) return;
    const r = this.range();
    const v = this.video;
    this.mode = 'sync';
    v.playbackRate = 1;
    v.currentTime = Math.max(r.start, r.end - this.delay);
    v.play().catch(() => {});
  }
}

// ---------------------------------------------------------------- camera mode
const Camera = {
  async start() {
    this.statusEl = $('#camStatus');
    this.code = store.get('camCode', null) || newCode();
    store.set('camCode', this.code);
    $('#camCode').textContent = this.code;
    this.facing = store.get('camFacing', 'environment');
    this.quality = store.get('camQuality', '720p30');
    $('#camQuality').value = this.quality;

    $('#camQuality').onchange = async (e) => {
      this.quality = e.target.value; store.set('camQuality', this.quality);
      await this.openStream();
    };
    $('#camFlip').onclick = async () => {
      this.facing = this.facing === 'environment' ? 'user' : 'environment';
      store.set('camFacing', this.facing);
      await this.openStream();
    };
    $('#camNewCode').onclick = () => {
      this.code = newCode(); store.set('camCode', this.code);
      $('#camCode').textContent = this.code;
      this.idRetries = 0;
      this.startPeer();
    };
    $('#camQr').onclick = () => this.startQr();
    $('#camQrCancel').onclick = () => this.cancelQr();
    $('#camDim').onclick = () => { $('#dimmer').hidden = false; };
    $('#dimmer').onclick = () => { $('#dimmer').hidden = true; };

    Wake.on();
    try {
      await this.openStream();
    } catch (e) {
      setStatus(this.statusEl, 'Camera blocked: ' + e.message, 'bad');
      return;
    }
    setInterval(() => this.updateInfo(), 2000);
    if (!window.Peer) { setStatus(this.statusEl, 'No pairing server (no internet?): use QR pair', 'warn'); return; }
    this.idRetries = 0;
    this.startPeer();
  },

  // ----- QR pairing: show our offer, then read the tablet's answer through the lens
  async startQr() {
    this.cancelQr();
    const msg = $('#camQrMsg');
    $('#camQrPanel').hidden = false;
    $('#camQrCanvas').hidden = true;
    if (!canScanQr()) { setQrMsg(msg, "This browser can't read QR codes. Use Chrome on Android.", 'bad'); return; }
    if (!this.stream) { setQrMsg(msg, 'Camera is not running.', 'bad'); return; }
    setQrMsg(msg, 'Preparing…');
    const conn = new DirectConn();
    const sid = newCode();
    this.qrConn = conn;
    this.qrSid = sid;
    let text;
    try {
      text = await conn.makeOffer(sid);
    } catch (e) {
      if (this.qrConn === conn) setQrMsg(msg, "Couldn't start pairing: " + e.message, 'bad');
      return;
    }
    if (this.qrConn !== conn) return;
    drawQr($('#camQrCanvas'), text);
    setQrMsg(msg, "1. Tablet: Viewer → Scan QR, aim at this screen. 2. Then hold the tablet's screen in front of this phone's camera.");
    this.scanner = new QrScanner($('#camPreview'), (t) => this.onQrScan(t));
  },

  onQrScan(text) {
    const m = unpackSdp(text);
    if (!m || m.kind !== 'a' || m.sid !== this.qrSid || !this.qrConn) return false;
    const conn = this.qrConn;
    this.qrConn = null;
    const msg = $('#camQrMsg');
    $('#camQrCanvas').hidden = true;
    setQrMsg(msg, 'Connecting…');
    this.attach(conn);
    conn.on('open', () => { $('#camQrPanel').hidden = true; });
    const fail = async (why) => {
      if (conn.open || conn.failed) return;
      conn.failed = true;
      const detail = await conn.report();
      const current = this.conn === conn;
      conn.close();
      if (!current) return; // replaced by another pairing meanwhile
      $('#camQrPanel').hidden = false;
      setQrMsg(msg, `Couldn't connect (${why}). Are both devices on the same hotspot? Tap Cancel, then QR pair to try again.\n\n${detail}`, 'bad');
    };
    conn.acceptAnswer(m).catch((e) => fail(e.message));
    setTimeout(() => fail('timed out'), QR_CONNECT_MS);
    return true;
  },

  cancelQr() {
    this.scanner?.stop(); this.scanner = null;
    if (this.qrConn) { this.qrConn.close(); this.qrConn = null; }
    $('#camQrPanel').hidden = true;
  },

  async openStream() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = await openCamera(this.facing, this.quality);
    $('#camPreview').srcObject = this.stream;
    $('#camPreview').style.transform = this.facing === 'user' ? 'scaleX(-1)' : '';
    if (this.conn) this.restartRecording();
  },

  startPeer() {
    if (this.peer) { this.peer.removeAllListeners?.(); this.peer.destroy(); }
    const peer = new Peer(ID_PREFIX + this.code, { debug: 1 });
    this.peer = peer;
    setStatus(this.statusEl, 'Registering code…');
    peer.on('open', () => {
      this.idRetries = 0;
      if (!this.conn) setStatus(this.statusEl, 'Ready: enter this code on the tablet');
    });
    peer.on('connection', (conn) => this.attach(conn));
    peer.on('disconnected', () => {
      // Lost the pairing server. An existing viewer link keeps working; reconnect for new ones.
      setTimeout(() => { if (this.peer === peer && !peer.destroyed) peer.reconnect(); }, 2000);
    });
    peer.on('error', (err) => {
      if (this.peer !== peer) return;
      if (err.type === 'unavailable-id') {
        // Usually our own previous session still registered. Wait for it to expire, then give up.
        if (++this.idRetries <= 6) {
          setStatus(this.statusEl, 'Code still registered from last time, retrying…', 'warn');
          setTimeout(() => { if (this.peer === peer) this.startPeer(); }, 5000);
        } else {
          setStatus(this.statusEl, 'Code busy, tap "New code"', 'bad');
        }
      } else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
        setStatus(this.statusEl, 'No connection to pairing server, retrying…', 'warn');
        setTimeout(() => { if (this.peer === peer) this.startPeer(); }, 5000);
      } else {
        console.warn('peer error', err);
      }
    });
  },

  attach(conn) {
    if (this.conn && this.conn !== conn) { try { this.conn.close(); } catch { /* ignore */ } }
    this.conn = conn;
    conn.on('open', () => {
      const dc = dataChannel(conn);
      dc.addEventListener('message', (e) => {
        if (typeof e.data !== 'string' || this.conn !== conn) return;
        let msg; try { msg = JSON.parse(e.data); } catch { return; }
        if (msg.type === 'hello') { this.viewerMimes = msg.mimes; this.restartRecording(); }
        if (msg.type === 'restart') this.restartRecording();
      });
    });
    const gone = () => {
      if (this.conn !== conn) return;
      this.conn = null;
      this.stopRecording();
      setStatus(this.statusEl, conn instanceof DirectConn
        ? 'Viewer left: tap QR pair to pair again'
        : 'Viewer left, waiting for it to reconnect…', 'warn');
    };
    conn.on('close', gone);
    conn.on('error', gone);
  },

  restartRecording() {
    this.stopRecording();
    if (!this.conn || !this.stream) return;
    const mime = recorderMimes().find((m) => !this.viewerMimes || this.viewerMimes.includes(m));
    if (!mime) { setStatus(this.statusEl, 'Phone and tablet share no video format', 'bad'); return; }
    const sender = new ChunkSender(dataChannel(this.conn));
    this.sender = sender;
    sender.sendText(JSON.stringify({ type: 'start', mime }));
    this.rec = new ChunkRecorder(this.stream, mime, QUALITIES[this.quality].bps, (buf) => {
      if (sender.dead) return;
      sender.sendBinary(buf);
      if (sender.backlog > MAX_BACKLOG) {
        setStatus(this.statusEl, 'Link too slow: restarted stream (try a lower quality)', 'warn');
        this.restartRecording();
      }
    });
    this.lastSent = 0;
    setStatus(this.statusEl, 'Streaming to viewer ● ' + mime.split('=')[1]);
  },

  stopRecording() {
    this.rec?.stop(); this.rec = null;
    this.sender?.close(); this.sender = null;
  },

  updateInfo() {
    const track = this.stream?.getVideoTracks()[0];
    const s = track?.getSettings() || {};
    let text = s.width ? `${s.width}×${s.height} @ ${Math.round(s.frameRate || 0)}fps` : '';
    if (this.sender) {
      const mbps = ((this.sender.sentBytes - this.lastSent) * 8) / 2e6;
      this.lastSent = this.sender.sentBytes;
      text += ` · ${mbps.toFixed(1)} Mbps`;
      if (this.sender.backlog > 2e6) text += ` · backlog ${(this.sender.backlog / 1e6).toFixed(1)} MB`;
    }
    $('#camInfo').textContent = text;
  },
};

// ---------------------------------------------------------------- viewer / solo mode
const Viewer = {
  start(solo) {
    this.solo = solo;
    this.statusEl = $('#viewStatus');
    const msg = $('#viewMsg');
    const badge = $('#lagBadge');

    this.player = new DelayPlayer($('#replay'), {
      onError: (text) => setStatus(this.statusEl, text, 'bad'),
      onNeedRestart: (why) => { console.warn('restart:', why); this.requestRestart(); },
      onTick: (t) => {
        if (!t) {
          badge.hidden = true;
          msg.hidden = !(this.solo || this.connected);
          msg.textContent = 'Waiting for video…';
          return;
        }
        if (t.mode === 'buffering') {
          badge.hidden = true;
          msg.hidden = false;
          msg.innerHTML = `<div><b>${Math.floor(t.have)} / ${t.delay}s</b>Building delay…</div>`;
          return;
        }
        msg.hidden = true;
        badge.hidden = false;
        if (t.mode === 'review') {
          badge.className = 'badge review';
          badge.textContent = t.paused ? 'PAUSED' : `REPLAY ${this.player.reviewRate}×`;
        } else {
          badge.className = 'badge';
          badge.textContent = `${t.lag.toFixed(1)}s behind`;
        }
        if (t.stale && !this.solo && this.connected) setStatus(this.statusEl, 'No new video from camera…', 'warn');
        $('#bFreeze').textContent = t.mode === 'review' && t.paused ? '▶ Play' : '❚❚ Freeze';
      },
    });

    // Controls
    const delay = $('#delay');
    delay.value = this.player.delay;
    $('#delayVal').textContent = delay.value + 's';
    delay.oninput = () => {
      $('#delayVal').textContent = delay.value + 's';
      this.player.setDelay(Number(delay.value));
    };
    $('#bFreeze').onclick = () => this.player.freezeToggle();
    $('#bReplay').onclick = () => this.player.replay(5);
    $('#bBack').onclick = () => this.player.step(-1);
    $('#bFwd').onclick = () => this.player.step(1);
    $('#bSpeed').onclick = () => { $('#bSpeed').textContent = speedLabel(this.player.cycleSpeed()); };
    $('#bSync').onclick = () => this.player.resume();
    $('#bFull').onclick = toggleFullscreen;
    $('#replay').onclick = () => (this.player.mode === 'sync' ? this.player.freezeToggle() : this.player.resume());
    document.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') return;
      const k = e.key;
      if (k === ' ') { e.preventDefault(); this.player.freezeToggle(); }
      else if (k === 'ArrowLeft') this.player.step(-1);
      else if (k === 'ArrowRight') this.player.step(1);
      else if (k === 'r') this.player.replay(5);
      else if (k === 'Enter' || k === 'l') this.player.resume();
    });

    Wake.on();
    if (solo) return this.startSolo();

    // Remote viewer
    const input = $('#codeInput');
    input.value = store.get('lastCode', '');
    $('#scanBtn').onclick = () => this.startScan();
    $('#viewQrCancel').onclick = () => {
      if (this.conn instanceof DirectConn && !this.conn.open) this.dropPeer();
      this.cancelScan();
    };
    $('#connectForm').onsubmit = (e) => {
      e.preventDefault();
      const code = input.value.trim().toUpperCase();
      if (code.length !== CODE_LEN) { setStatus(this.statusEl, `Code is ${CODE_LEN} characters`, 'warn'); return; }
      input.blur();
      this.connect(code);
    };
    if (!window.Peer) { setStatus(this.statusEl, 'No pairing server (no internet?): tap Scan QR', 'warn'); return; }
    if (input.value) this.connect(input.value);
    else setStatus(this.statusEl, 'Enter the code shown on the phone');
  },

  // ----- solo: this device's camera feeds its own delay player
  async startSolo() {
    $('#connectForm').hidden = true;
    const facing = store.get('soloFacing', 'user');
    try {
      this.stream = await openCamera(facing, '720p30');
    } catch (e) {
      setStatus(this.statusEl, 'Camera blocked: ' + e.message, 'bad'); return;
    }
    const pip = $('#pip');
    pip.hidden = false;
    pip.srcObject = this.stream;
    pip.style.transform = facing === 'user' ? 'scaleX(-1)' : '';
    $('#replay').style.transform = facing === 'user' ? 'scaleX(-1)' : '';
    setStatus(this.statusEl, 'Solo: live view top-right, delayed replay full screen');
    this.requestRestart();
  },

  requestRestart() {
    if (this.solo) {
      this.rec?.stop();
      const mime = recorderMimes().find((m) => playerMimes().includes(m));
      if (!mime) { setStatus(this.statusEl, "This browser can't record + replay WebM", 'bad'); return; }
      this.player.reset(mime);
      this.rec = new ChunkRecorder(this.stream, mime, QUALITIES['720p30'].bps, (buf) => this.player.push(buf));
      return;
    }
    const dc = this.conn && dataChannel(this.conn);
    if (dc?.readyState === 'open') dc.send(JSON.stringify({ type: 'restart' }));
  },

  // ----- remote: pair with the camera through PeerJS
  connect(code) {
    this.cancelScan();
    this.direct = false;
    this.code = code;
    store.set('lastCode', code);
    if (!this.peer || this.peer.destroyed) {
      const peer = new Peer({ debug: 1 });
      this.peer = peer;
      setStatus(this.statusEl, 'Reaching pairing server…');
      peer.on('open', () => this.dial());
      peer.on('disconnected', () => {
        setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000);
      });
      peer.on('error', (err) => {
        if (err.type === 'peer-unavailable') {
          setStatus(this.statusEl, `Camera ${this.code} not found: is the phone on the Camera screen?`, 'warn');
        } else {
          setStatus(this.statusEl, 'Connection problem (' + err.type + '), retrying…', 'warn');
        }
        this.scheduleRedial();
      });
    } else if (this.peer.open) {
      this.dial();
    }
  },

  dial() {
    clearTimeout(this.redialT);
    clearTimeout(this.openT);
    if (this.conn) { const old = this.conn; this.conn = null; try { old.close(); } catch { /* ignore */ } }
    this.connected = false;
    const conn = this.peer.connect(ID_PREFIX + this.code, { serialization: 'raw', reliable: true });
    setStatus(this.statusEl, `Connecting to ${this.code}…`);
    this.openT = setTimeout(async () => {
      if (this.conn !== conn || conn.open) return;
      const detail = await iceSummary(conn.peerConnection);
      if (this.conn !== conn || conn.open) return;
      setStatus(this.statusEl, `Couldn't reach camera ${this.code}, retrying… (${detail.replace(/\n/g, ' | ')})`, 'warn');
      this.scheduleRedial(0);
    }, 12000);
    this.wire(conn, `Connected to ${this.code}`, () => {
      setStatus(this.statusEl, 'Lost the camera, reconnecting…', 'warn');
      this.scheduleRedial();
    });
  },

  /** Make conn the current link (PeerJS or direct) and hook up its events. */
  wire(conn, connectedText, onLost) {
    this.conn = conn;
    this.linkLabel = connectedText;
    conn.on('open', () => {
      if (this.conn !== conn) return;
      clearTimeout(this.openT);
      this.connected = true;
      const dc = dataChannel(conn);
      dc.binaryType = 'arraybuffer';
      dc.addEventListener('message', (e) => { if (this.conn === conn) this.onMessage(e.data); });
      dc.send(JSON.stringify({ type: 'hello', mimes: playerMimes() }));
      setStatus(this.statusEl, connectedText);
    });
    const lost = () => {
      if (this.conn !== conn) return;
      this.connected = false;
      onLost();
    };
    conn.on('close', lost);
    conn.on('error', lost);
  },

  // ----- QR pairing: scan the phone's offer, then show our answer for the phone to read
  dropPeer() {
    clearTimeout(this.redialT);
    clearTimeout(this.openT);
    if (this.conn) { const old = this.conn; this.conn = null; try { old.close(); } catch { /* ignore */ } }
    this.connected = false;
    if (this.peer) { try { this.peer.destroy(); } catch { /* ignore */ } this.peer = null; }
  },

  async startScan() {
    this.cancelScan();
    this.direct = true;
    this.dropPeer();
    this.player.teardown();
    const msg = $('#viewQrMsg');
    const video = $('#scanVideo');
    $('#viewQrPanel').hidden = false;
    $('#viewQrCanvas').hidden = true;
    if (!canScanQr()) { setQrMsg(msg, "This browser can't read QR codes. Use Chrome on Android.", 'bad'); return; }
    setQrMsg(msg, 'Opening camera…');
    const token = (this.scanToken = {});
    try {
      // Holding camera access also lets Chrome share real local addresses instead of hiding them.
      this.scanStream = await openCamera('environment', '720p30');
    } catch (e) {
      if (this.scanToken === token) setQrMsg(msg, 'Camera blocked: ' + e.message, 'bad');
      return;
    }
    if (this.scanToken !== token) { this.stopScanCamera(); return; }
    video.srcObject = this.scanStream;
    video.hidden = false;
    video.play().catch(() => {});
    setQrMsg(msg, "Aim at the QR code on the phone (Camera → QR pair).");
    this.scanner = new QrScanner(video, (t) => this.onQrScan(t));
  },

  onQrScan(text) {
    const m = unpackSdp(text);
    if (!m || m.kind !== 'o') return false;
    this.answerOffer(m);
    return true;
  },

  async answerOffer(offer) {
    const msg = $('#viewQrMsg');
    const token = this.scanToken;
    setQrMsg(msg, 'Got it, preparing reply…');
    const conn = new DirectConn();
    this.wire(conn, 'Connected (QR)', () => {
      setStatus(this.statusEl, 'Lost the camera: tap Scan QR to pair again', 'warn');
    });
    conn.on('open', () => { if (this.conn === conn) this.cancelScan(); });
    let text;
    try {
      text = await conn.acceptOffer(offer);
    } catch (e) {
      if (this.conn === conn) setQrMsg(msg, "Couldn't read that code: " + e.message, 'bad');
      return;
    }
    this.stopScanCamera();
    if (this.conn !== conn || this.scanToken !== token || conn.open) return;
    $('#scanVideo').hidden = true;
    drawQr($('#viewQrCanvas'), text);
    setQrMsg(msg, "Now hold this screen in front of the phone's camera.");
    setStatus(this.statusEl, 'Waiting for the phone to read the QR…');
    setTimeout(async () => {
      if (this.conn !== conn || conn.open) return;
      const detail = await conn.report();
      if (this.conn !== conn || conn.open) return;
      conn.close();
      $('#viewQrCanvas').hidden = true;
      setQrMsg(msg, `Couldn't connect. Are both devices on the same hotspot? Tap Cancel, then Scan QR to try again.\n\n${detail}`, 'bad');
    }, QR_CONNECT_MS + 15000);
  },

  stopScanCamera() {
    this.scanner?.stop(); this.scanner = null;
    this.scanStream?.getTracks().forEach((t) => t.stop());
    this.scanStream = null;
    $('#scanVideo').srcObject = null;
  },

  cancelScan() {
    this.scanToken = null;
    this.stopScanCamera();
    $('#viewQrPanel').hidden = true;
    $('#scanVideo').hidden = true;
    $('#viewQrCanvas').hidden = true;
  },

  scheduleRedial(ms = 3000) {
    if (this.direct) return;
    clearTimeout(this.redialT);
    this.redialT = setTimeout(() => {
      const p = this.peer;
      if (!p || p.destroyed) return this.connect(this.code);
      if (p.disconnected) { p.reconnect(); this.scheduleRedial(); return; }
      if (p.open) this.dial(); else this.scheduleRedial();
    }, ms);
  },

  onMessage(d) {
    if (typeof d === 'string') {
      let m; try { m = JSON.parse(d); } catch { return; }
      if (m.type === 'start') {
        this.acc = null;
        this.player.reset(m.mime);
        setStatus(this.statusEl, `${this.linkLabel} ● ${m.mime.split('=')[1] || 'webm'}`);
      } else if (m.type === 'chunk') {
        this.acc = new Uint8Array(m.bytes);
        this.got = 0;
      }
      return;
    }
    if (!this.acc) return;
    const u = new Uint8Array(d);
    if (this.got + u.byteLength > this.acc.byteLength) { this.acc = null; return; } // out of step; wait for next chunk
    this.acc.set(u, this.got);
    this.got += u.byteLength;
    if (this.got === this.acc.byteLength) {
      this.player.push(this.acc.buffer);
      this.acc = null;
    }
  },
};

function speedLabel(r) { return 'Speed ' + (r === 1 ? '1×' : r === 0.5 ? '½×' : '¼×'); }

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) { await document.exitFullscreen(); return; }
    await document.documentElement.requestFullscreen();
    await screen.orientation?.lock?.('landscape');
  } catch { /* not supported */ }
}

// ---------------------------------------------------------------- connection check
/*
 * Run on each device and compare. Tells apart "WebRTC is blocked on this device"
 * (loopback fails: VPN, ad blocker, browser setting), "no usable local address"
 * (no host candidates) and "devices can't reach each other" (both pass here, but
 * pairing still fails: Wi-Fi client isolation, different subnets).
 */
const Check = {
  start() {
    $('#checkRun').onclick = () => this.run();
    $('#checkCopy').onclick = async () => {
      try { await navigator.clipboard.writeText($('#checkOut').textContent); $('#checkCopy').textContent = 'Copied'; } catch { /* select manually */ }
    };
    this.run();
  },

  log(line) { $('#checkOut').textContent += line + '\n'; },

  async run() {
    if (this.running) return;
    this.running = true;
    $('#checkRun').disabled = true;
    $('#checkOut').textContent = '';
    const log = (l) => this.log(l);
    log(`Serve Replay v${APP_VERSION} · ${new Date().toLocaleString()}`);
    log(`Browser: ${navigator.userAgent}`);
    log(`Online: ${navigator.onLine}${navigator.connection?.type ? ' · network ' + navigator.connection.type : ''}`);
    log(`QR scanning: ${canScanQr() ? 'yes' : 'NO'} · record: ${recorderMimes()[0] || 'NO'} · play: ${playerMimes()[0] || 'NO'}`);

    let stream = null;
    try {
      stream = await openCamera('environment', '720p30'); // camera permission unlocks real local addresses
      log('Camera: allowed');
    } catch (e) {
      log(`Camera: ${e.name} (local addresses will be hidden as .local names)`);
    }

    log('');
    log('1. Local addresses (no internet needed):');
    const host = await this.gather([]);
    log('   ' + (host.join('\n   ') || 'NONE: WebRTC found no network to use'));

    log('2. WebRTC loopback on this device:');
    log('   ' + await this.loopback());

    log('3. Internet path (STUN):');
    const stun = await this.gather([{ urls: 'stun:stun.l.google.com:19302' }]);
    const srflx = stun.filter((c) => c.includes('srflx'));
    log('   ' + (srflx.join('\n   ') || 'none (no internet, or UDP blocked)'));

    log('4. Pairing server (PeerJS):');
    log('   ' + await this.peerServer());

    stream?.getTracks().forEach((t) => t.stop());
    log('');
    log('Done. Run this on both devices while they are on the same network, then compare the addresses in 1.');
    $('#checkRun').disabled = false;
    this.running = false;
  },

  /** Candidates this device offers, as "address port type protocol". */
  async gather(iceServers) {
    const pc = new RTCPeerConnection({ iceServers });
    const out = new Set();
    pc.createDataChannel('probe');
    const done = new Promise((resolve) => {
      pc.onicecandidate = (e) => {
        if (!e.candidate) { resolve(); return; }
        const c = e.candidate;
        out.add(`${c.address || '?'} ${c.port || ''} ${c.type || ''} ${c.protocol || ''}`.replace(/\s+/g, ' ').trim());
      };
      setTimeout(resolve, 6000);
    });
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await done;
    } catch (e) {
      out.add('error: ' + e.message);
    }
    pc.close();
    return [...out];
  },

  /** Two peer connections inside this page, no servers: does a data channel open at all? */
  async loopback() {
    const a = new RTCPeerConnection({ iceServers: [] });
    const b = new RTCPeerConnection({ iceServers: [] });
    a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
    b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
    const da = a.createDataChannel('t', { negotiated: true, id: 0 });
    b.createDataChannel('t', { negotiated: true, id: 0 });
    const t0 = performance.now();
    const opened = new Promise((resolve) => {
      da.onopen = () => resolve(true);
      setTimeout(() => resolve(false), 8000);
    });
    let result;
    try {
      await a.setLocalDescription(await a.createOffer());
      await b.setRemoteDescription(a.localDescription);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription);
      result = (await opened)
        ? `OK in ${Math.round(performance.now() - t0)} ms`
        : `FAILED: WebRTC is blocked on this device (VPN, ad blocker or browser setting?) · ${await iceSummary(a)}`;
    } catch (e) {
      result = 'FAILED: ' + e.message;
    }
    a.close(); b.close();
    return result;
  },

  peerServer() {
    if (!window.Peer) return Promise.resolve("PeerJS didn't load (no internet, or unpkg.com blocked)");
    return new Promise((resolve) => {
      const p = new Peer({ debug: 0 });
      const end = (text) => { clearTimeout(t); try { p.destroy(); } catch { /* ignore */ } resolve(text); };
      const t = setTimeout(() => end('no answer in 8 s'), 8000);
      p.on('open', () => end('reachable'));
      p.on('error', (e) => end('error: ' + e.type));
    });
  },
};

// ---------------------------------------------------------------- routing
function route() {
  const mode = location.hash.slice(1);
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  if (mode === 'camera') {
    $('#camera').classList.add('active');
    Camera.start();
  } else if (mode === 'viewer' || mode === 'solo') {
    $('#viewer').classList.add('active');
    Viewer.start(mode === 'solo');
  } else if (mode === 'check') {
    $('#check').classList.add('active');
    Check.start();
  } else {
    $('#home').classList.add('active');
    $('#version').textContent = 'v' + APP_VERSION;
  }
}
// Switching modes reloads the page so cameras, peers and buffers are released cleanly.
window.addEventListener('hashchange', () => location.reload());
route();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW registration failed', e));
}
