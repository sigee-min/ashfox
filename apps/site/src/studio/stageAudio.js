import { computeWaveformBars } from '@ashfox/internal-contracts';

const formatClock = (seconds) => {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
};

const emptyPeaks = Object.freeze([]);

/** Peaks for the variant actually playing; the build emits both arrays for alternate sounds. */
export const variantPeaks = (entry, variant) => {
  const peaks = variant === 'alternate' ? entry?.alternatePeaks : entry?.peaks;
  return Array.isArray(peaks) ? peaks : emptyPeaks;
};

const queryAudioElements = (root) => {
  const canvas = root.querySelector('[data-audio-canvas]');
  return {
    stage: root.querySelector('[data-stage-audio]'),
    audio: root.querySelector('[data-studio-audio]'),
    canvas,
    ctx: canvas?.getContext('2d') || null,
    playBtn: root.querySelector('[data-audio-play]'),
    loopBtn: root.querySelector('[data-audio-loop]'),
    timeEl: root.querySelector('[data-audio-time]'),
    variantGroup: root.querySelector('[data-audio-variants]'),
    baseBtn: root.querySelector('[data-audio-variant="base"]'),
    altBtn: root.querySelector('[data-audio-variant="alternate"]'),
  };
};

const currentDuration = (audio, activeEntry) => {
  if (audio && Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
  return activeEntry?.meta?.durationSec || 0;
};

const currentProgress = (audio, activeEntry) => {
  const dur = currentDuration(audio, activeEntry);
  if (!dur || !audio) return 0;
  return Math.max(0, Math.min(1, audio.currentTime / dur));
};

const waveformBars = (state, width, height) => {
  const peaks = variantPeaks(state.activeEntry, state.variant);
  const cached = state.geometry;
  if (cached?.peaks === peaks && cached.width === width && cached.height === height) {
    return cached.bars;
  }
  const bars = computeWaveformBars(peaks, {
    width,
    height,
    paddingY: 12,
    minBarHeight: 4,
    barWidthRatio: 0.62,
    minBarWidth: 2,
    minCeiling: 0.01,
  });
  state.geometry = { peaks, width, height, bars };
  return bars;
};

const drawWaveform = (els, state) => {
  const { canvas, ctx, audio } = els;
  if (!canvas || !ctx || !state.activeEntry) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = canvas.clientWidth || 560;
  const height = canvas.clientHeight || 160;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const bars = waveformBars(state, width, height);
  if (!bars.length) return;
  const progress = currentProgress(audio, state.activeEntry);

  for (const bar of bars) {
    ctx.fillStyle = bar.ratio <= progress ? '#e69a43' : 'rgba(208, 214, 224, 0.26)';
    ctx.beginPath();
    ctx.roundRect(bar.x, bar.y, bar.width, bar.height, Math.min(2, bar.width / 2));
    ctx.fill();
  }

  const headX = Math.max(1, Math.min(width - 1, progress * width));
  ctx.fillStyle = '#f7f8f8';
  ctx.fillRect(headX - 1, 8, 2, height - 16);
};

const updateTimeReadout = (els, state) => {
  const { timeEl, audio } = els;
  if (!timeEl || !audio) return;
  const dur = currentDuration(audio, state.activeEntry);
  if (dur > 0 && dur < 10) {
    const cur = Number.isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime : 0;
    timeEl.textContent = `${cur.toFixed(2)}s / ${dur.toFixed(2)}s`;
    return;
  }
  timeEl.textContent = `${formatClock(audio.currentTime)} / ${formatClock(dur)}`;
};

const syncPlayButton = (els, copy) => {
  const { playBtn, audio } = els;
  if (!playBtn || !audio) return;
  const playing = !audio.paused && !audio.ended;
  playBtn.textContent = playing
    ? `⏸ ${copy.motionPause || 'Pause'}`
    : `▶ ${copy.motionPlay || 'Play'}`;
  playBtn.setAttribute('aria-pressed', String(playing));
};

const bindControlListeners = (els, state, actions) => {
  const { audio, canvas, playBtn, loopBtn, baseBtn, altBtn } = els;
  playBtn?.addEventListener('click', () => {
    if (!audio) return;
    if (audio.paused) void audio.play().catch(() => {});
    else audio.pause();
  });
  loopBtn?.addEventListener('click', () => {
    state.looping = !state.looping;
    if (audio) audio.loop = state.looping;
    loopBtn.setAttribute('aria-pressed', String(state.looping));
  });
  baseBtn?.addEventListener('click', () => actions.setVariant('base', !audio?.paused));
  altBtn?.addEventListener('click', () => actions.setVariant('alternate', !audio?.paused));
  canvas?.addEventListener('pointerdown', (e) => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    actions.seekToRatio((e.clientX - rect.left) / rect.width);
  });
};

const bindMediaListeners = (els, state, copy, actions) => {
  const { audio, stage, canvas } = els;
  audio?.addEventListener('loadedmetadata', () => {
    if (state.pendingSeekRatio !== null && audio.duration > 0) {
      audio.currentTime = state.pendingSeekRatio * audio.duration;
      state.pendingSeekRatio = null;
    }
    actions.refreshView();
  });
  audio?.addEventListener('play', () => {
    syncPlayButton(els, copy);
    actions.stopLoopRaf();
    state.rafId = window.requestAnimationFrame(actions.tick);
  });
  for (const evt of ['pause', 'ended']) {
    audio?.addEventListener(evt, () => {
      syncPlayButton(els, copy);
      actions.stopLoopRaf();
      actions.refreshView();
    });
  }
  audio?.addEventListener('timeupdate', () => {
    if (!state.rafId) actions.refreshView();
  });

  if (typeof ResizeObserver !== 'undefined' && canvas) {
    new ResizeObserver(() => {
      if (stage && !stage.hidden) drawWaveform(els, state);
    }).observe(canvas);
  }
};

const createAudioActions = (els, state, copy) => {
  const refreshView = () => {
    drawWaveform(els, state);
    updateTimeReadout(els, state);
  };
  const stopLoopRaf = () => {
    if (!state.rafId) return;
    window.cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  };
  const tick = () => {
    refreshView();
    const { audio } = els;
    state.rafId = audio && !audio.paused && !audio.ended ? window.requestAnimationFrame(tick) : 0;
  };
  const seekToRatio = (ratio) => {
    const clamped = Math.max(0, Math.min(1, ratio));
    const dur = currentDuration(els.audio, state.activeEntry);
    if (!els.audio) return;
    if (els.audio.readyState >= 1 && dur > 0) {
      els.audio.currentTime = clamped * dur;
      state.pendingSeekRatio = null;
    } else {
      state.pendingSeekRatio = clamped;
    }
    refreshView();
  };
  const setVariant = (nextVariant, autoplay = false) => {
    if (!state.activeEntry || !els.audio) return;
    const variant =
      nextVariant === 'alternate' && state.activeEntry.alternateHref ? 'alternate' : 'base';
    if (variant === state.variant) return;
    state.variant = variant;
    state.pendingSeekRatio = null;
    els.audio.src =
      state.variant === 'alternate'
        ? state.activeEntry.alternateHref
        : state.activeEntry.outputHref;
    els.baseBtn?.setAttribute('aria-pressed', String(state.variant === 'base'));
    els.altBtn?.setAttribute('aria-pressed', String(state.variant === 'alternate'));
    refreshView();
    if (autoplay) void els.audio.play().catch(() => {});
  };
  return { refreshView, stopLoopRaf, tick, seekToRatio, setVariant, copy };
};

export const initStageAudio = (root, copy) => {
  const els = queryAudioElements(root);
  const state = {
    activeEntry: null,
    geometry: null,
    variant: null,
    looping: false,
    rafId: 0,
    pendingSeekRatio: null,
  };
  const actions = createAudioActions(els, state, copy);
  bindControlListeners(els, state, actions);
  bindMediaListeners(els, state, copy, actions);

  const show = (entry) => {
    state.activeEntry = entry;
    // A newly shown asset has no selected media variant yet.
    state.variant = null;
    if (!els.stage || !els.audio) return;
    els.stage.hidden = false;
    els.audio.pause();
    state.looping = Boolean(entry.meta?.loop);
    els.audio.loop = state.looping;
    els.loopBtn?.setAttribute('aria-pressed', String(state.looping));
    if (els.variantGroup) els.variantGroup.hidden = !entry.alternateHref;
    actions.setVariant('base', false);
    syncPlayButton(els, copy);
    window.requestAnimationFrame(() => drawWaveform(els, state));
  };

  return {
    show,
    hide: () => {
      actions.stopLoopRaf();
      els.audio?.pause();
      if (els.stage) els.stage.hidden = true;
    },
    togglePlay: () => {
      if (!els.audio || els.stage?.hidden) return;
      if (els.audio.paused) void els.audio.play().catch(() => {});
      else els.audio.pause();
    },
    isActive: () => Boolean(els.stage && !els.stage.hidden),
  };
};
