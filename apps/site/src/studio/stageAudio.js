import { computeWaveformBars } from '@ashfox/internal-contracts';
import { playLabel } from './stage/hud.js';

const currentDuration = (audio, entry) =>
  audio.duration > 0 && Number.isFinite(audio.duration) ? audio.duration : entry.meta.durationSec;

export const initStageAudio = (root, copy) => {
  const canvas = root.querySelector('[data-audio-canvas]');
  const els = {
    stage: root.querySelector('[data-stage-audio]'),
    audio: root.querySelector('[data-studio-audio]'),
    canvas,
    ctx: canvas.getContext('2d'),
    playBtn: root.querySelector('[data-audio-play]'),
    loopBtn: root.querySelector('[data-audio-loop]'),
    bar: root.querySelector('[data-audio-bar]'),
    seek: root.querySelector('[data-audio-seek]'),
    timeEl: root.querySelector('[data-audio-time]'),
    variantGroup: root.querySelector('[data-audio-variants]'),
    baseBtn: root.querySelector('[data-audio-variant="base"]'),
    altBtn: root.querySelector('[data-audio-variant="alternate"]'),
  };
  let activeEntry = null;
  let geometry = null;
  let variant = null;
  let looping = false;
  let rafId = 0;
  let pendingSeekRatio = null;

  const currentProgress = () =>
    pendingSeekRatio ??
    Math.min(1, els.audio.currentTime / currentDuration(els.audio, activeEntry));

  const drawWaveform = () => {
    const { ctx } = els;
    if (!activeEntry) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth || 560;
    const height = canvas.clientHeight || 160;
    const rw = Math.round(width * dpr);
    const rh = Math.round(height * dpr);
    if (canvas.width !== rw || canvas.height !== rh) [canvas.width, canvas.height] = [rw, rh];
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const peaks = variant === 'alternate' ? activeEntry.alternatePeaks : activeEntry.peaks;
    if (geometry?.peaks !== peaks || geometry.width !== width || geometry.height !== height) {
      geometry = {
        peaks,
        width,
        height,
        bars: computeWaveformBars(peaks, {
          width,
          height,
          paddingY: 12,
          minBarHeight: 4,
          barWidthRatio: 0.62,
          minBarWidth: 2,
          minCeiling: 0.01,
        }),
      };
    }
    const progress = currentProgress();
    const style = getComputedStyle(canvas);
    const played = style.getPropertyValue('--fox');
    // At rest the whole sound is drawn; while it plays, what is left to hear turns quiet.
    for (const bar of geometry.bars) {
      ctx.fillStyle = !progress || bar.ratio <= progress ? played : style.color;
      ctx.fillRect(bar.x, bar.y, bar.width, bar.height);
    }
    if (!progress) return;
    ctx.fillStyle = style.getPropertyValue('--fox-lit');
    ctx.fillRect(Math.max(1, Math.min(width - 1, progress * width)) - 1, 8, 2, height - 16);
  };

  const refreshView = () => {
    drawWaveform();
    const { timeEl, audio } = els;
    const dur = currentDuration(audio, activeEntry);
    timeEl.textContent = `${audio.currentTime.toFixed(1)} / ${dur.toFixed(1)} s`;
    els.seek.value = String(Math.round(currentProgress() * 1000));
  };

  const syncPlayButton = () => {
    const { playBtn, audio } = els;
    const playing = !audio.paused && !audio.ended;
    playBtn.textContent = playLabel(playing, copy);
    playBtn.setAttribute('aria-pressed', String(playing));
  };

  const stopLoopRaf = () => {
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = 0;
  };
  const tick = () => {
    refreshView();
    const { audio } = els;
    rafId = !audio.paused && !audio.ended ? window.requestAnimationFrame(tick) : 0;
  };
  const setVariant = (nextVariant, autoplay = false) => {
    const next = nextVariant === 'alternate' && activeEntry.alternateHref ? 'alternate' : 'base';
    if (next === variant) return;
    variant = next;
    pendingSeekRatio = null;
    els.audio.src = variant === 'alternate' ? activeEntry.alternateHref : activeEntry.outputHref;
    els.baseBtn.setAttribute('aria-pressed', String(variant === 'base'));
    els.altBtn.setAttribute('aria-pressed', String(variant === 'alternate'));
    refreshView();
    if (autoplay) void els.audio.play().catch(() => {});
  };
  const togglePlay = () => {
    if (els.stage.hidden) return;
    if (els.audio.paused) void els.audio.play().catch(() => {});
    else els.audio.pause();
  };

  els.playBtn.addEventListener('click', togglePlay);
  els.loopBtn.addEventListener('click', () => {
    looping = !looping;
    els.audio.loop = looping;
    els.loopBtn.setAttribute('aria-pressed', String(looping));
  });
  els.baseBtn.addEventListener('click', () => setVariant('base', !els.audio.paused));
  els.altBtn.addEventListener('click', () => setVariant('alternate', !els.audio.paused));
  // A position chosen before the sound has loaded waits for its length.
  const seekTo = (ratio) => {
    const dur = currentDuration(els.audio, activeEntry);
    if (els.audio.readyState >= 1 && dur > 0) els.audio.currentTime = ratio * dur;
    else {
      pendingSeekRatio = ratio;
      els.audio.preload = 'metadata';
    }
    refreshView();
  };
  canvas.addEventListener('pointerdown', (e) => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width > 0) seekTo(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)));
  });
  els.seek.addEventListener('input', () => seekTo(Number(els.seek.value) / 1000));

  const { audio } = els;
  audio.addEventListener('loadedmetadata', () => {
    if (pendingSeekRatio !== null && audio.duration > 0) {
      audio.currentTime = pendingSeekRatio * audio.duration;
      pendingSeekRatio = null;
    }
    refreshView();
  });
  audio.addEventListener('play', () => {
    syncPlayButton();
    stopLoopRaf();
    rafId = window.requestAnimationFrame(tick);
  });
  for (const evt of ['pause', 'ended']) {
    audio.addEventListener(evt, () => {
      syncPlayButton();
      stopLoopRaf();
      refreshView();
    });
  }
  audio.addEventListener('timeupdate', () => {
    if (!rafId) refreshView();
  });
  new ResizeObserver(() => {
    if (!els.stage.hidden) drawWaveform();
  }).observe(canvas);

  return {
    show: (entry) => {
      activeEntry = entry;
      variant = null;
      els.stage.hidden = els.bar.hidden = false;
      els.audio.pause();
      els.audio.preload = 'none';
      looping = entry.meta.loop;
      els.audio.loop = looping;
      els.loopBtn.setAttribute('aria-pressed', String(looping));
      els.variantGroup.hidden = !entry.alternateHref;
      setVariant('base');
      syncPlayButton();
    },
    hide: () => {
      stopLoopRaf();
      els.audio.pause();
      els.stage.hidden = els.bar.hidden = true;
    },
    togglePlay,
  };
};
