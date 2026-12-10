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
    $('#camDim').onclick = () => { $('#dimmer').hidden = false; };
    $('#dimmer').onclick = () => { $('#dimmer').hidden = true; };

    Wake.on();
    try {
      await this.openStream();
    } catch (e) {
      setStatus(this.statusEl, 'Camera blocked: ' + e.message, 'bad');
      return;
    }
    if (!window.Peer) { setStatus(this.statusEl, "Couldn't load PeerJS (no internet?)", 'bad'); return; }
    this.idRetries = 0;
    this.startPeer();
    setInterval(() => this.updateInfo(), 2000);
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
      setStatus(this.statusEl, 'Viewer left, waiting for it to reconnect…', 'warn');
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
    $('#connectForm').onsubmit = (e) => {
      e.preventDefault();
      const code = input.value.trim().toUpperCase();
      if (code.length !== CODE_LEN) { setStatus(this.statusEl, `Code is ${CODE_LEN} characters`, 'warn'); return; }
      input.blur();
      this.connect(code);
    };
    if (!window.Peer) { setStatus(this.statusEl, "Couldn't load PeerJS (no internet?)", 'bad'); return; }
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
    this.conn = conn;
    setStatus(this.statusEl, `Connecting to ${this.code}…`);
    this.openT = setTimeout(() => { if (this.conn === conn && !conn.open) this.scheduleRedial(0); }, 12000);

    conn.on('open', () => {
      clearTimeout(this.openT);
      this.connected = true;
      const dc = dataChannel(conn);
      dc.binaryType = 'arraybuffer';
      dc.addEventListener('message', (e) => { if (this.conn === conn) this.onMessage(e.data); });
      dc.send(JSON.stringify({ type: 'hello', mimes: playerMimes() }));
      setStatus(this.statusEl, `Connected to ${this.code}`);
    });
    const lost = () => {
      if (this.conn !== conn) return;
      this.connected = false;
      setStatus(this.statusEl, 'Lost the camera, reconnecting…', 'warn');
      this.scheduleRedial();
    };
    conn.on('close', lost);
    conn.on('error', lost);
  },

  scheduleRedial(ms = 3000) {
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
        setStatus(this.statusEl, `Connected to ${this.code} ● ${m.mime.split('=')[1] || 'webm'}`);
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
  } else {
    $('#home').classList.add('active');
  }
}
// Switching modes reloads the page so cameras, peers and buffers are released cleanly.
window.addEventListener('hashchange', () => location.reload());
route();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW registration failed', e));
}
