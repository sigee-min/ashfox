import { previewHref } from '../previews.js';

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
// Flying needs a keyboard and a mouse to look around.
const canFly = window.matchMedia('(hover: hover) and (pointer: fine)');

export const createStage3dController = (els, hud, syncHud) => {
  let entry = null;
  let controller = null;
  let loadSeq = 0;
  let mountAbort = null;
  let pendingCommands = null;
  let resting = false;
  let flyHintSeen = false;
  const storeyField = document.createElement('label');
  storeyField.className = 'field';
  const storeys = storeyField.appendChild(document.createElement('select'));
  storeys.dataset.storeys = '';
  storeys.addEventListener('change', () =>
    controller.setStorey(storeys.value === '' ? null : Number(storeys.value)),
  );

  /** One of: 'closed' (picture), 'loading' (picture and progress), 'failed' (picture and Retry), 'ready'. */
  const setPhase = (phase) => {
    els.poster.hidden = phase === 'ready';
    els.loadingEl.hidden = phase !== 'loading';
    els.errorEl.hidden = els.retryBtn.hidden = phase !== 'failed';
    els.host3d.hidden = els.bar.hidden = phase === 'failed' || phase === 'closed';
  };
  const setProgress = (ratio) => {
    const percent = Math.round(Math.max(0, Math.min(1, ratio)) * 100);
    els.progressBarEl.style.width = `${percent}%`;
    els.loadingEl.setAttribute('aria-valuenow', percent);
  };
  const dispatch = (method, args, patch) => {
    if (controller) controller[method](...args);
    else if (pendingCommands) {
      pendingCommands.push([method, args]);
      if (patch) syncHud(patch);
    }
  };
  const setVal = (method, field, value) => dispatch(method, [value], { [field]: value });
  const invalidate = () => {
    storeyField.remove();
    loadSeq += 1;
    controller = null;
    pendingCommands = null;
    mountAbort?.abort();
    mountAbort = null;
    els.flyHint.hidden = true;
    return loadSeq;
  };
  // The keys are shown the first time someone flies and leave with the first use.
  const syncFlyHint = () => {
    const flying = hud.cameraMode === 'fly';
    els.flyHint.hidden = !flying || flyHintSeen;
    if (hud.pointerLocked) dismissFlyHint();
  };
  const dismissFlyHint = () => {
    if (els.flyHint.hidden) return;
    flyHintSeen = true;
    els.flyHint.hidden = true;
  };
  els.host3d.addEventListener('pointerdown', dismissFlyHint);
  document.addEventListener('keydown', dismissFlyHint);

  /** A one-shot effect ends empty, so it rests at its brightest moment instead. */
  const rest = () => {
    resting = true;
    controller.seekTime(entry.peakTimeSec);
  };
  const onState = (next) => {
    const ended = hud.playing && !next.playing && next.progress >= 1;
    syncHud(next);
    syncFlyHint();
    if (ended && entry.peakTimeSec) rest();
  };

  const load = async (nextEntry) => {
    entry = nextEntry;
    const seq = invalidate();
    const isWorld = entry.domain === 'world';
    mountAbort = new AbortController();
    const { signal } = mountAbort;
    pendingCommands = [];
    resting = false;
    const clips = entry.meta.clips ?? [];
    syncHud({
      clips,
      activeClip: clips[0] ?? null,
      playing: !reducedMotion.matches,
      lodMode: 'auto',
      availableLods: entry.meta.lods ?? [],
      triangles: entry.meta.triangles ?? 0,
      cameraMode: isWorld && canFly.matches ? 'fly' : 'orbit',
      pointerLocked: false,
      flySpeed: 1,
      progress: 0,
      time: 0,
      duration: 0,
    });
    els.flyBtn.hidden = !canFly.matches;
    setProgress(0);
    setPhase('loading');
    const initialSpeed = hud.speed;
    try {
      const result = await window.ashfoxWhenViewer(signal);
      if (seq !== loadSeq || result.status !== 'ready') return;
      const mounted = await result.viewer.mount(els.host3d, entry.outputHref, {
        domain: entry.domain,
        enableZoom: true,
        cameraMode: hud.cameraMode,
        wireframe: hud.wireframe,
        grid: hud.grid,
        autoRotate: hud.autoRotate,
        backdrop: hud.backdrop,
        maxPixelRatio: isWorld ? 1.5 : 2,
        signal,
        onProgress: (ratio) => seq === loadSeq && !controller && setProgress(ratio),
        onState: (next) => seq === loadSeq && controller && next && onState(next),
      });
      if (seq !== loadSeq || !mounted) return;
      const pending = pendingCommands;
      pendingCommands = null;
      controller = mounted;
      const floors = mounted.getState().storeys;
      if (floors.length) {
        const copy = JSON.parse(document.body.dataset.siteCopy);
        storeys.setAttribute('aria-label', copy.stageInterior);
        storeys.replaceChildren(new Option(copy.stageExterior, ''));
        for (const { id, label } of floors)
          storeys.add(new Option(`${copy.stageInterior} ${label}`, id));
        els.viewSelect.parentElement.after(storeyField);
      }
      mounted.setSpeed(initialSpeed);
      for (const [method, args] of pending) mounted[method](...args);
      if (entry.peakTimeSec && !mounted.getState().playing) rest();
      syncFlyHint();
    } catch {
      if (seq === loadSeq) controller = null;
    } finally {
      if (seq === loadSeq) {
        if (!controller) {
          pendingCommands = null;
          mountAbort.abort();
        }
        setPhase(controller ? 'ready' : 'failed');
      }
    }
  };

  return {
    load,
    retry: () => load(entry),
    showPoster: (nextEntry) => {
      els.poster.src = previewHref(nextEntry, 'poster');
      setPhase('closed');
    },
    stop: invalidate,
    setWireframe: (next) => setVal('setWireframe', 'wireframe', next),
    setGrid: (next) => setVal('setGrid', 'grid', next),
    setAutoRotate: (next) => setVal('setAutoRotate', 'autoRotate', next),
    setBackdrop: (backdrop) => setVal('setBackdrop', 'backdrop', backdrop),
    setFlying: (next) => {
      setVal('setCameraMode', 'cameraMode', next ? 'fly' : 'orbit');
      els.host3d.focus({ preventScroll: true });
    },
    setCameraPreset: (preset) =>
      dispatch(
        'setCameraPreset',
        [preset],
        preset !== 'reset' && hud.cameraMode === 'fly' ? { cameraMode: 'orbit' } : null,
      ),
    setLod: (lod) => setVal('setLod', 'lodMode', lod),
    selectClip: (clip) =>
      dispatch('setClip', [clip], {
        activeClip: clip,
        playing: true,
        progress: 0,
      }),
    togglePlaying: () => {
      if (resting) dispatch('replay', [], { playing: true, progress: 0 });
      else setVal('setPlaying', 'playing', !hud.playing);
      resting = false;
    },
    setSpeed: (speed) => setVal('setSpeed', 'speed', speed),
    seek: (norm01) => {
      resting = false;
      setVal('seek', 'progress', norm01);
    },
  };
};
