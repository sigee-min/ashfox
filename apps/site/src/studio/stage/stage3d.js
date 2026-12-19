import { rebuildMotionClips } from './hud.js';

export const createStage3dController = (els, hud, syncHud, getActiveEntry, copy) => {
  const state = { controller: null, ready: false, loadSeq: 0 };
  let unavailableEl = null;
  let mountAbort = null;
  let pendingCommands = null;

  const setLoading = (visible, progress = 0) => {
    if (els.loadingEl) els.loadingEl.hidden = !visible;
    if (els.progressBarEl)
      els.progressBarEl.style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
  };
  const setUnavailable = (visible) => {
    if (visible && !unavailableEl) {
      unavailableEl = document.createElement('div');
      unavailableEl.className = 'studio-loading';
      unavailableEl.setAttribute('role', 'status');
      unavailableEl.textContent = copy.viewerUnavailable;
      els.stage3d.append(unavailableEl);
    }
    if (unavailableEl) unavailableEl.hidden = !visible;
    if (els.host3d) els.host3d.hidden = visible;
  };
  const dispatch = (method, args, patch) => {
    if (state.ready && state.controller) state.controller[method](...args);
    else if (pendingCommands) {
      pendingCommands.push([method, args]);
      if (patch) syncHud(patch);
    }
  };
  const setVal = (method, field, value) => dispatch(method, [value], { [field]: value });
  const invalidate = () => {
    const seq = ++state.loadSeq;
    state.controller = null;
    state.ready = false;
    pendingCommands = null;
    mountAbort?.abort();
    mountAbort = null;
    return seq;
  };
  const selectClip = (clip) =>
    dispatch('setClip', [clip], { activeClip: clip, playing: true, progress: 0 });

  const load = async (entry) => {
    if (!els.stage3d || !els.host3d) return;
    const seq = invalidate();
    mountAbort = new AbortController();
    els.stage3d.hidden = false;
    setUnavailable(false);
    pendingCommands = [];
    const clips = Array.isArray(entry.meta?.clips) ? entry.meta.clips : [];
    syncHud({
      clips,
      activeClip: clips[0] ?? null,
      playing: !window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches,
      lodMode: 'auto',
      availableLods: entry.meta?.lods || [],
      triangles: entry.meta?.triangles ?? 0,
      grid: entry.domain === 'world' ? false : hud.grid,
      cameraMode: entry.domain === 'world' ? 'fly' : 'orbit',
      pointerLocked: false,
      flySpeed: 1,
      progress: 0,
    });
    rebuildMotionClips(els, clips, hud, getActiveEntry(), selectClip);
    setLoading(true, 0.15);
    const mountOpts = {
      domain: entry.domain,
      enableZoom: true,
      cameraMode: hud.cameraMode,
      wireframe: hud.wireframe,
      grid: hud.grid,
      autoRotate: hud.autoRotate,
      backdrop: hud.backdrop,
      maxPixelRatio: entry.domain === 'world' ? 1.5 : 2,
      structures: entry.domain === 'world' ? entry.structures : undefined,
    };
    const initialSpeed = hud.speed;
    const signal = mountAbort.signal;
    try {
      const result = await window.ashfoxWhenViewer(signal);
      if (seq !== state.loadSeq || result.status !== 'ready') return;
      const mounted = await result.viewer.mount(els.host3d, entry.outputHref, {
        ...mountOpts,
        signal,
        onProgress: (ratio) =>
          seq === state.loadSeq && !signal.aborted && !state.ready && setLoading(true, ratio),
        onState: (next) => {
          if (seq !== state.loadSeq || !next || !state.ready) return;
          const clipsChanged =
            next.clips !== undefined &&
            (next.clips.length !== hud.clips.length ||
              next.clips.some((clip, i) => clip !== hud.clips[i]));
          syncHud(next);
          if (clipsChanged) rebuildMotionClips(els, next.clips, hud, getActiveEntry(), selectClip);
        },
      });
      if (seq === state.loadSeq && mounted) {
        const pending = pendingCommands;
        pendingCommands = null;
        state.controller = mounted;
        state.ready = true;
        mounted.setSpeed(initialSpeed);
        for (const [method, args] of pending) mounted[method](...args);
      }
    } catch {
      if (seq === state.loadSeq) {
        state.controller = null;
        state.ready = false;
      }
    } finally {
      if (seq === state.loadSeq) {
        if (!state.ready) {
          pendingCommands = null;
          mountAbort.abort();
          setUnavailable(true);
        }
        setLoading(false);
      }
    }
  };

  return {
    state,
    load,
    stop: () => {
      invalidate();
      setUnavailable(false);
      setLoading(false);
    },
    setWireframe: (next) => setVal('setWireframe', 'wireframe', Boolean(next)),
    setGrid: (next) => setVal('setGrid', 'grid', Boolean(next)),
    setAutoRotate: (next) => setVal('setAutoRotate', 'autoRotate', Boolean(next)),
    setBackdrop: (backdrop) => setVal('setBackdrop', 'backdrop', backdrop),
    setCameraMode: (mode) =>
      setVal('setCameraMode', 'cameraMode', mode === 'fly' ? 'fly' : 'orbit'),
    setCameraPreset: (preset) =>
      dispatch(
        'setCameraPreset',
        [preset],
        preset !== 'reset' && hud.cameraMode === 'fly' ? { cameraMode: 'orbit' } : null,
      ),
    setLod: (lod) => setVal('setLod', 'lodMode', lod),
    toggleFullscreen: () => {
      if (state.ready && typeof state.controller?.toggleFullscreen === 'function')
        return void state.controller.toggleFullscreen();
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      else void els.stage3d?.requestFullscreen?.().catch(() => {});
    },
    selectClip,
    setPlaying: (playing) => setVal('setPlaying', 'playing', Boolean(playing)),
    setSpeed: (speed) => setVal('setSpeed', 'speed', Number(speed)),
    seek: (norm01) => setVal('seek', 'progress', norm01),
    replay: () => dispatch('replay', [], { playing: true, progress: 0 }),
  };
};
