import { computeWaveformBars } from '@ashfox/internal-contracts';

const formatClock = (seconds) => {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  return `${Math.floor(safe / 60)}:${String(Math.floor(safe % 60)).padStart(2, '0')}`;
};

const currentDuration = (audio, entry) =>
  audio && Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration
    : entry?.meta?.durationSec || 0;

const currentProgress = (audio, entry) => {
  const dur = currentDuration(audio, entry);
  return dur && audio ? Math.max(0, Math.min(1, audio.currentTime / dur)) : 0;
};

export const initStageAudio = (root, copy) => {
  const canvas = root.querySelector('[data-audio-canvas]');
  const els = {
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
  let activeEntry = null;
  let geometry = null;
  let variant = null;
  let looping = false;
  let rafId = 0;
  let pendingSeekRatio = null;

  const drawWaveform = () => {
    const { ctx, audio } = els;
    if (!canvas || !ctx || !activeEntry) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth || 560;
    const height = canvas.clientHeight || 160;
    const rw = Math.round(width * dpr);
    const rh = Math.round(height * dpr);
    if (canvas.width !== rw || canvas.height !== rh) [canvas.width, canvas.height] = [rw, rh];
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const raw = variant === 'alternate' ? activeEntry.alternatePeaks : activeEntry.peaks;
    const peaks = Array.isArray(raw) ? raw : [];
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
    if (!geometry.bars.length) return;
    const progress = currentProgress(audio, activeEntry);
    for (const bar of geometry.bars) {
      ctx.fillStyle = bar.ratio <= progress ? '#e69a43' : 'rgba(208, 214, 224, 0.26)';
      ctx.beginPath();
      ctx.roundRect(bar.x, bar.y, bar.width, bar.height, Math.min(2, bar.width / 2));
      ctx.fill();
    }
    ctx.fillStyle = '#f7f8f8';
    ctx.fillRect(Math.max(1, Math.min(width - 1, progress * width)) - 1, 8, 2, height - 16);
  };

  const refreshView = () => {
    drawWaveform();
    const { timeEl, audio } = els;
    if (!timeEl || !audio) return;
    const dur = currentDuration(audio, activeEntry);
    if (dur > 0 && dur < 10) {
      const cur =
        Number.isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime : 0;
      timeEl.textContent = `${cur.toFixed(2)}s / ${dur.toFixed(2)}s`;
    } else timeEl.textContent = `${formatClock(audio.currentTime)} / ${formatClock(dur)}`;
  };

  const syncPlayButton = () => {
    const { playBtn, audio } = els;
    if (!playBtn || !audio) return;
    const playing = !audio.paused && !audio.ended;
    playBtn.textContent = playing
      ? `⏸ ${copy.motionPause || 'Pause'}`
      : `▶ ${copy.motionPlay || 'Play'}`;
    playBtn.setAttribute('aria-pressed', String(playing));
  };

  const stopLoopRaf = () => {
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = 0;
  };
  const tick = () => {
    refreshView();
    const { audio } = els;
    rafId = audio && !audio.paused && !audio.ended ? window.requestAnimationFrame(tick) : 0;
  };
  const setVariant = (nextVariant, autoplay = false) => {
    if (!activeEntry || !els.audio) return;
    const next = nextVariant === 'alternate' && activeEntry.alternateHref ? 'alternate' : 'base';
    if (next === variant) return;
    variant = next;
    pendingSeekRatio = null;
    els.audio.src = variant === 'alternate' ? activeEntry.alternateHref : activeEntry.outputHref;
    els.baseBtn?.setAttribute('aria-pressed', String(variant === 'base'));
    els.altBtn?.setAttribute('aria-pressed', String(variant === 'alternate'));
    refreshView();
    if (autoplay) void els.audio.play().catch(() => {});
  };
  const togglePlay = () => {
    if (!els.audio || els.stage?.hidden) return;
    if (els.audio.paused) void els.audio.play().catch(() => {});
    else els.audio.pause();
  };

  els.playBtn?.addEventListener('click', togglePlay);
  els.loopBtn?.addEventListener('click', () => {
    looping = !looping;
    if (els.audio) els.audio.loop = looping;
    els.loopBtn.setAttribute('aria-pressed', String(looping));
  });
  els.baseBtn?.addEventListener('click', () => setVariant('base', !els.audio?.paused));
  els.altBtn?.addEventListener('click', () => setVariant('alternate', !els.audio?.paused));
  canvas?.addEventListener('pointerdown', (e) => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || !els.audio) return;
    const clamped = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const dur = currentDuration(els.audio, activeEntry);
    if (els.audio.readyState >= 1 && dur > 0) {
      els.audio.currentTime = clamped * dur;
      pendingSeekRatio = null;
    } else pendingSeekRatio = clamped;
    refreshView();
  });

  const { audio } = els;
  audio?.addEventListener('loadedmetadata', () => {
    if (pendingSeekRatio !== null && audio.duration > 0) {
      audio.currentTime = pendingSeekRatio * audio.duration;
      pendingSeekRatio = null;
    }
    refreshView();
  });
  audio?.addEventListener('play', () => {
    syncPlayButton();
    stopLoopRaf();
    rafId = window.requestAnimationFrame(tick);
  });
  for (const evt of ['pause', 'ended']) {
    audio?.addEventListener(evt, () => {
      syncPlayButton();
      stopLoopRaf();
      refreshView();
    });
  }
  audio?.addEventListener('timeupdate', () => {
    if (!rafId) refreshView();
  });
  if (typeof ResizeObserver !== 'undefined' && canvas) {
    new ResizeObserver(() => {
      if (els.stage && !els.stage.hidden) drawWaveform();
    }).observe(canvas);
  }

  return {
    show: (entry) => {
      activeEntry = entry;
      variant = null;
      if (!els.stage || !els.audio) return;
      els.stage.hidden = false;
      els.audio.pause();
      looping = Boolean(entry.meta?.loop);
      els.audio.loop = looping;
      els.loopBtn?.setAttribute('aria-pressed', String(looping));
      if (els.variantGroup) els.variantGroup.hidden = !entry.alternateHref;
      setVariant('base', false);
      syncPlayButton();
      window.requestAnimationFrame(drawWaveform);
    },
    hide: () => {
      stopLoopRaf();
      els.audio?.pause();
      if (els.stage) els.stage.hidden = true;
    },
    togglePlay,
    isActive: () => Boolean(els.stage && !els.stage.hidden),
  };
};
