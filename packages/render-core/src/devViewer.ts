import * as THREE from 'three';
import { configureStudioRendererTone, createStudioEnvironmentMap } from './viewportEnvironment';
import type { DevViewerState, ViewerContext } from './devViewer/contract';
import {
  createViewerDom,
  renderDiagnostics,
  renderEntrySelect,
  renderInspectSelection,
} from './devViewer/dom';
import { createEntryIntent } from './devViewer/intent';
import {
  attachOrbitControls,
  pickAtPointer,
  resizeViewport,
  updateCameraView,
} from './devViewer/orbit';
import {
  mount2dContent,
  mountModelContent,
  mountStructureContent,
  mountVfxContent,
  setupSceneLighting,
} from './devViewer/scene';

const applyViewerState = async (ctx: ViewerContext, state: DevViewerState): Promise<void> => {
  ctx.dom.titleEl.textContent = `${state.entry} (${state.kind})`;
  const delta =
    state.auditDelta !== null ? ` (${state.auditDelta >= 0 ? '+' : ''}${state.auditDelta})` : '';
  ctx.dom.auditEl.textContent = `Audit: ${state.auditScore !== null ? `${state.auditScore}${delta}` : '-'}`;
  renderEntrySelect(ctx.dom, state.products, state.selected);
  renderDiagnostics(ctx.dom, state.diagnostics);
  ctx.activeRefs = state.inspectRefs;
  renderInspectSelection(ctx.dom, state.inspectRefs[0] ?? null);
  if (!state.ok) return;
  ctx.disposeActive();
  ctx.tick = null;
  ctx.dom.playback.replaceChildren();
  ctx.selectable = [];
  ctx.highlight = null;
  ctx.activeScene = new THREE.Scene();
  setupSceneLighting(ctx.activeScene, ctx.environmentTarget);
  if (state.document) return mountModelContent(ctx, state.document);
  if (state.structure) return mountStructureContent(ctx, state.structure, state.inspectRefs);
  if (state.vfx) return mountVfxContent(ctx, state.vfx);
  mount2dContent(ctx, state);
};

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

export const mountDevViewer = (): void => {
  const dom = createViewerDom();
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  configureStudioRendererTone(renderer);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  dom.viewport.appendChild(renderer.domElement);
  const environmentTarget = createStudioEnvironmentMap(renderer);
  const ctx: ViewerContext = {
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
    tick: null,
  };
  window.addEventListener('beforeunload', () => {
    ctx.disposeActive();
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
  const entryIntent = createEntryIntent(new URLSearchParams(window.location.search).get('entry'));
  const refresh = async (): Promise<void> => {
    const res = await fetch('/api/state');
    if (!res.ok) return;
    const state = (await res.json()) as DevViewerState;
    const requested = entryIntent(state.selected);
    if (requested && (await selectEntry(requested))) return;
    syncEntryParam(state.selected || null);
    await applyViewerState(ctx, state);
  };
  dom.entrySelect.onchange = () => void selectEntry(dom.entrySelect.value);
  const frame = (ms: number): void => {
    if (ctx.tick) {
      ctx.tick(ms / 1000);
      ctx.renderer.render(ctx.activeScene, ctx.camera);
    }
    window.requestAnimationFrame(frame);
  };
  window.requestAnimationFrame(frame);
  void refresh();
  const events = new EventSource('/events');
  events.onmessage = () => void refresh();
};
