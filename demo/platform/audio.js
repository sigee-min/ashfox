const MASTER_GAIN = 0.8;
const NEAR = 6;
const ROLLOFF = 18;
const MAX_PAN = 0.85;
/** Positional one-shots playing at once; a new one past the cap replaces the farthest. */
export const VOICE_CAP = 12;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

// Gain falloff and stereo pan for a world-space emitter relative to the listener camera.
const spatialize = (camera, at) => {
  if (!camera?.matrixWorld || !at) return { gain: 1, pan: 0, dist: 0 };
  const e = camera.matrixWorld.elements;
  const dx = (at[0] ?? at.x ?? 0) - e[12];
  const dy = (at[1] ?? at.y ?? 0) - e[13];
  const dz = (at[2] ?? at.z ?? 0) - e[14];
  const dist = Math.hypot(dx, dy, dz);
  const gain = 1 / (1 + Math.max(0, dist - NEAR) / ROLLOFF);
  if (dist < 1e-3) return { gain, pan: 0, dist };
  // Column 0 of the camera world matrix is its right vector.
  const rx = e[0];
  const ry = e[1];
  const rz = e[2];
  const rl = Math.hypot(rx, ry, rz) || 1;
  const pan = ((dx * rx + dy * ry + dz * rz) / (dist * rl)) * MAX_PAN;
  return { gain, pan: clamp(pan, -1, 1), dist };
};

/**
 * Voice cap for positional one-shots. `admit(dist)` returns true when a sound at `dist` may
 * play, stopping the farthest live voice when the cap is full (a new sound farther than every
 * live voice is dropped instead). `track(src, dist)` registers a started voice.
 */
export const createVoiceCap = (cap = VOICE_CAP) => {
  const voices = new Set();
  const stop = (v) => {
    voices.delete(v);
    try {
      v.src.stop();
    } catch {
      // Already stopped.
    }
  };
  return {
    admit: (dist) => {
      if (voices.size < cap) return true;
      let far = null;
      for (const v of voices) if (!far || v.dist > far.dist) far = v;
      if (!far || far.dist <= dist) return false;
      stop(far);
      return true;
    },
    track: (src, dist) => {
      const v = { src, dist };
      voices.add(v);
      const prev = src.onended;
      src.onended = (e) => {
        voices.delete(v);
        prev?.(e);
      };
      return v;
    },
    get size() {
      return voices.size;
    },
    clear: () => {
      for (const v of [...voices]) stop(v);
    },
  };
};

const audioCtor = () => {
  const g = typeof window !== 'undefined' ? window : globalThis;
  return g.AudioContext || g.webkitAudioContext || null;
};

/**
 * Web Audio playback for a simulation. Muted by default; `enable()` (or unmuting) must happen in
 * a user gesture so the AudioContext may start.
 *
 * @param {{[id:string]:string}} hrefs sound id to URL
 */
export const createAudio = (hrefs = {}) => {
  let ctx = null;
  let master = null;
  let muted = true;
  let listener = null;
  const buffers = new Map();
  const pending = new Map();
  const lastPlayed = new Map();
  // key -> { id, gain, src, g }; entries without `src` wait for their buffer to decode.
  const loops = new Map();
  // While paused, loop entries are kept (and may still be requested or finish decoding) silently.
  let loopsPaused = false;
  const voices = createVoiceCap();

  const ensureContext = () => {
    if (ctx) return ctx;
    const Ctor = audioCtor();
    if (!Ctor) return null;
    ctx = new Ctor();
    master = ctx.createGain();
    master.gain.value = muted ? 0 : MASTER_GAIN;
    master.connect(ctx.destination);
    return ctx;
  };

  const startLoop = (entry) => {
    const buf = buffers.get(entry.id);
    if (loopsPaused || !ctx || !buf || entry.src) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const g = ctx.createGain();
    g.gain.value = entry.gain;
    src.connect(g).connect(master);
    src.start();
    entry.src = src;
    entry.g = g;
  };

  const load = (id) => {
    if (buffers.has(id) || pending.has(id) || !hrefs[id] || !ensureContext()) return;
    const p = fetch(hrefs[id])
      .then((r) => r.arrayBuffer())
      .then((ab) => ctx.decodeAudioData(ab))
      .then((buf) => {
        buffers.set(id, buf);
        for (const entry of loops.values()) if (entry.id === id) startLoop(entry);
      })
      .catch(() => {})
      .finally(() => pending.delete(id));
    pending.set(id, p);
  };

  const stopEntry = (entry) => {
    try {
      entry.src?.stop();
    } catch {
      // Already stopped.
    }
    entry.src = null;
  };

  const loop = (key, id, gain) => {
    const cur = loops.get(key);
    if (!gain) {
      if (cur) stopEntry(cur);
      loops.delete(key);
      return;
    }
    if (cur && cur.id === id) {
      cur.gain = gain;
      if (cur.g && Number.isFinite(gain)) cur.g.gain.value = gain;
      return;
    }
    if (cur) stopEntry(cur);
    const entry = { id, gain, src: null, g: null };
    loops.set(key, entry);
    startLoop(entry);
  };

  const play = (id, { gain = 1, pan = 0, rate = 1, minGap = 0.06, at = null } = {}) => {
    const buf = buffers.get(id);
    if (muted || !ctx || !buf) return false;
    const now = ctx.currentTime;
    if (now - (lastPlayed.get(id) ?? -Infinity) < minGap) return false;
    let finalGain = gain;
    let finalPan = pan;
    let dist = null;
    if (at && listener) {
      const s = spatialize(listener, at);
      finalGain *= s.gain;
      finalPan = clamp(pan + s.pan, -1, 1);
      dist = Number.isFinite(s.dist) ? s.dist : null;
    }
    if (!Number.isFinite(finalGain) || !Number.isFinite(finalPan))
      [finalGain, finalPan] = [gain, pan];
    if (!(finalGain >= 0.01) || !Number.isFinite(rate)) return false;
    if (dist != null && !voices.admit(dist)) return false;
    lastPlayed.set(id, now);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    g.gain.value = finalGain;
    const p = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (p) p.pan.value = finalPan;
    src.connect(g);
    if (p) g.connect(p).connect(master);
    else g.connect(master);
    src.start();
    if (dist != null) voices.track(src, dist);
    return true;
  };

  const enable = () => {
    if (!ensureContext()) return;
    void ctx.resume?.();
    for (const id of Object.keys(hrefs)) load(id);
  };

  const stopLoops = () => {
    for (const entry of loops.values()) stopEntry(entry);
    loops.clear();
    loopsPaused = false;
  };

  // Pause silences the loop sources but keeps their entries, so resume restarts the same
  // channels (callers cache the selected track and never request it again).
  const pauseLoops = () => {
    loopsPaused = true;
    for (const entry of loops.values()) stopEntry(entry);
  };

  const resumeLoops = () => {
    loopsPaused = false;
    for (const entry of loops.values()) startLoop(entry);
  };

  return {
    enable,
    get muted() {
      return muted;
    },
    setMuted: (value) => {
      muted = Boolean(value);
      if (!muted) enable();
      if (master) master.gain.value = muted ? 0 : MASTER_GAIN;
    },
    play,
    loop,
    stopLoops,
    pauseLoops,
    resumeLoops,
    setListener: (camera) => {
      listener = camera || null;
    },
    get voices() {
      return voices.size;
    },
    dispose: () => {
      stopLoops();
      voices.clear();
      void ctx?.close?.();
      ctx = null;
      master = null;
      buffers.clear();
    },
  };
};

/** Headless stand-in with the same API as `createAudio`. */
export const createNullAudio = () => ({
  enable: () => {},
  muted: true,
  setMuted: () => {},
  play: () => false,
  loop: () => {},
  stopLoops: () => {},
  pauseLoops: () => {},
  resumeLoops: () => {},
  setListener: () => {},
  dispose: () => {},
});
