import * as THREE from 'three';
import { createStudioEnvironmentMap } from './sceneMaterials';
import type { DevViewerState, ViewerContext } from './devViewer/contract';
import { createViewerDom, renderDiagnostics, renderInspectSelection } from './devViewer/dom';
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

export type { DevDiagnostic, DevInspectRef, DevViewerState } from './devViewer/contract';

const applyViewerState = async (ctx: ViewerContext, state: DevViewerState): Promise<void> => {
  ctx.dom.titleEl.textContent = `${state.entry} (${state.kind})`;
  const delta =
    state.auditDelta !== null ? ` (${state.auditDelta >= 0 ? '+' : ''}${state.auditDelta})` : '';
  ctx.dom.auditEl.textContent = `Audit: ${state.auditScore !== null ? `${state.auditScore}${delta}` : '-'}`;
  renderDiagnostics(ctx.dom, state.diagnostics);
  ctx.activeRefs = state.inspectRefs;
  renderInspectSelection(ctx.dom, state.inspectRefs[0] ?? null);
  if (!state.ok) return;
  ctx.disposeActive();
  ctx.selectable = [];
  ctx.highlight = null;
  ctx.activeScene = new THREE.Scene();
  setupSceneLighting(ctx.activeScene, ctx.environmentTarget);
  if (state.document) return mountModelContent(ctx, state.document);
  if (state.structure) return mountStructureContent(ctx, state.structure, state.inspectRefs);
  if (state.vfx) return mountVfxContent(ctx, state.vfx);
  mount2dContent(ctx, state);
};

export const mountDevViewer = (): void => {
  const dom = createViewerDom();
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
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
  const refresh = async (): Promise<void> => {
    const res = await fetch('/api/state');
    if (res.ok) await applyViewerState(ctx, (await res.json()) as DevViewerState);
  };
  void refresh();
  const events = new EventSource('/events');
  events.onmessage = () => void refresh();
};
