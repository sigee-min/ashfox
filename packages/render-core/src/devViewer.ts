import * as THREE from 'three';
import { configureStudioRendererTone, createStudioEnvironmentMap } from './viewportEnvironment';
import type { DevViewerState, ViewerContext } from './devViewer/contract';
import { createViewerDom } from './devViewer/dom';
import { subscribeDevViewerState } from './devViewer/events';
import { createEntryIntent } from './devViewer/intent';
import {
  attachOrbitControls,
  pickAtPointer,
  resizeViewport,
  updateCameraView,
} from './devViewer/orbit';
import { createDevViewerRefresher, disposeDevViewer } from './devViewer/state';

/** Mirrors the session's selection into `?entry=` so a reload reopens what is on screen. */
const syncEntryParam = (id: string | null): void => {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set('entry', id);
  else url.searchParams.delete('entry');
  window.history.replaceState(null, '', url);
};

/** Selects the previewed entry; the server rebuilds and pushes an update. */
const selectEntry = async (id: string): Promise<boolean> => {
  const res = await fetch(`/api/select?entry=${encodeURIComponent(id)}`, { method: 'POST' });
  if (!res.ok) syncEntryParam(null);
  return res.ok;
};

const fetchDevViewerState = async (): Promise<DevViewerState | null> => {
  const res = await fetch('/api/state');
  if (!res.ok) return null;
  return (await res.json()) as DevViewerState;
};

const createInitialContext = (
  dom: ReturnType<typeof createViewerDom>,
  renderer: THREE.WebGLRenderer,
  environmentTarget: THREE.WebGLRenderTarget,
): ViewerContext => ({
  dom,
  renderer,
  environmentTarget,
  camera: new THREE.PerspectiveCamera(42, 1, 0.1, 1000),
  orbit: { theta: 0.7, phi: 1.05, radius: 24, target: new THREE.Vector3() },
  activeRefs: [],
  selectable: [],
  highlight: null,
  activeScene: new THREE.Scene(),
  disposeActive: () => {},
  disposeSceneLighting: () => {},
  loadToken: 0,
  disposed: false,
  tick: null,
});

export const mountDevViewer = (): void => {
  const dom = createViewerDom();
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  configureStudioRendererTone(renderer);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  dom.viewport.appendChild(renderer.domElement);
  const environmentTarget = createStudioEnvironmentMap(renderer);
  const ctx = createInitialContext(dom, renderer, environmentTarget);
  let rafId: number | null = null;
  const events = new EventSource('/events');
  window.addEventListener('beforeunload', () => {
    events.close();
    if (rafId !== null) window.cancelAnimationFrame(rafId);
    disposeDevViewer(ctx);
    environmentTarget.dispose();
    renderer.dispose();
  });
  window.addEventListener('resize', () => resizeViewport(ctx));
  attachOrbitControls(
    renderer.domElement,
    ctx.orbit,
    () => updateCameraView(ctx),
    (x, y) => pickAtPointer(ctx, x, y),
  );
  const refresh = createDevViewerRefresher(ctx, {
    fetchState: fetchDevViewerState,
    resolveEntryIntent: createEntryIntent(new URLSearchParams(window.location.search).get('entry')),
    selectEntry,
    syncEntryParam,
  });
  dom.entrySelect.onchange = () => void selectEntry(dom.entrySelect.value);
  const frame = (ms: number): void => {
    if (ctx.disposed) return;
    if (ctx.tick) {
      ctx.tick(ms / 1000);
      ctx.renderer.render(ctx.activeScene, ctx.camera);
    }
    rafId = window.requestAnimationFrame(frame);
  };
  rafId = window.requestAnimationFrame(frame);
  subscribeDevViewerState(events, refresh);
};
