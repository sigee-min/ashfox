import * as THREE from 'three';
import { computeRenderedSceneBounds } from '../../../../packages/library/sdk/three/adapters/v185';
import { resolveBuildReviewClip } from '../capture/buildReviewClip';
import { loadModelGlbScene } from '../glbModel';
import { buildStructureScene } from '../glbStruct';
import { loadVfxGlbScene } from '../glbVfx';
import { createGroundContactShadow } from '../viewportEnvironment';
import type { CommitAssetSpec } from '../viewer/assetViewer';
import type { DevInspectRef, DevViewerState, SceneMountLoaders, ViewerContext } from './contract';
import {
  createSoundPreviews,
  el,
  renderDiagnostics,
  renderEntrySelect,
  renderInspectSelection,
  renderPlaybackControls,
} from './dom';

interface DevViewerRefreshDeps {
  readonly fetchState: () => Promise<DevViewerState | null>;
  readonly resolveEntryIntent: (selected: string) => string | null;
  readonly selectEntry: (id: string) => Promise<boolean>;
  readonly syncEntryParam: (id: string | null) => void;
  readonly loaders?: SceneMountLoaders;
}

const DEFAULT_LOADERS: SceneMountLoaders = {
  loadModel: loadModelGlbScene,
  buildStructure: buildStructureScene,
  loadVfx: loadVfxGlbScene,
};
const PICK_RAYCASTER = new THREE.Raycaster();
const PICK_NDC = new THREE.Vector2();

const clearSelectionHighlight = (ctx: ViewerContext): void => {
  ctx.highlight?.removeFromParent();
  ctx.highlight?.dispose();
  ctx.highlight = null;
};

const matchInspectRef = (
  hit: THREE.Intersection,
  refs: readonly DevInspectRef[],
): DevInspectRef | null => {
  const direct = hit.object.userData.inspectRef as DevInspectRef | undefined;
  if (direct) return direct;
  const id = hit.object.userData.nodeId;
  if (typeof id === 'string') {
    return refs.find((r) => r.id === id || r.symbol === id || id.endsWith(`/${r.id}`)) ?? null;
  }
  return refs[0] ?? null;
};

/** Raycast pointer coordinates against selectable objects and highlight the hit bounding box. */
export const pickAtPointer = (ctx: ViewerContext, clientX: number, clientY: number): void => {
  const r = ctx.viewer.renderer.domElement.getBoundingClientRect();
  PICK_NDC.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
  PICK_RAYCASTER.setFromCamera(PICK_NDC, ctx.viewer.camera);
  const hits = PICK_RAYCASTER.intersectObjects(ctx.selectable, true);
  if (hits.length === 0) {
    if (!ctx.highlight) return;
    clearSelectionHighlight(ctx);
    renderInspectSelection(ctx.dom, ctx.activeRefs[0] ?? null);
    return ctx.viewer.renderNow(0);
  }
  renderInspectSelection(ctx.dom, matchInspectRef(hits[0]!, ctx.activeRefs));
  clearSelectionHighlight(ctx);
  ctx.highlight = new THREE.BoxHelper(hits[0]!.object, '#ffaa33');
  ctx.viewer.scene.add(ctx.highlight);
  ctx.viewer.renderNow(0);
};

const resetDevOverlays = (ctx: ViewerContext): void => {
  clearSelectionHighlight(ctx);
  ctx.dom.playback.replaceChildren();
  ctx.dom.preview2d.replaceChildren();
  ctx.dom.preview2d.style.display = 'none';
  ctx.selectable = [];
  ctx.activeRefs = [];
  renderInspectSelection(ctx.dom, null);
};

const collectMeshes = (root: THREE.Object3D): THREE.Object3D[] => {
  const out: THREE.Object3D[] = [];
  root.traverse((o) => {
    if (o instanceof THREE.Mesh) out.push(o);
  });
  return out;
};

const addStructurePickBoxes = (
  refs: readonly DevInspectRef[],
  selectable: THREE.Object3D[],
  group: THREE.Object3D,
): (() => void) => {
  const disposables: { dispose: () => void }[] = [];
  for (const ref of refs) {
    if (!ref.position || !ref.dims) continue;
    const [sx, sy, sz] = ref.dims;
    if (sx <= 0 || sy <= 0 || sz <= 0) continue;
    const geo = new THREE.BoxGeometry(sx, sy, sz);
    const mat = new THREE.MeshBasicMaterial({ visible: false });
    const proxy = new THREE.Mesh(geo, mat);
    proxy.position.set(
      ref.position[0] + sx / 2,
      ref.position[1] + sy / 2,
      ref.position[2] + sz / 2,
    );
    proxy.userData.inspectRef = ref;
    group.add(proxy);
    selectable.push(proxy);
    disposables.push(geo, mat);
  }
  return () => disposables.forEach((item) => item.dispose());
};

const commit3d = (
  ctx: ViewerContext,
  refs: readonly DevInspectRef[],
  spec: CommitAssetSpec,
  selectable: THREE.Object3D[],
  restPose?: boolean,
): void => {
  if (!spec.look) {
    spec.dispose?.();
    throw new Error('Missing compiled asset look');
  }
  ctx.viewer.commitContent({
    scene: new THREE.Scene(),
    frameOptions: { enableZoom: true },
    ...spec,
  });
  resetDevOverlays(ctx);
  ctx.activeRefs = refs;
  ctx.selectable = selectable;
  renderInspectSelection(ctx.dom, refs[0] ?? null);
  if (restPose !== undefined) renderPlaybackControls(ctx.dom, ctx.viewer, restPose);
};

const mount2dContent = (ctx: ViewerContext, state: DevViewerState): void => {
  const soundPreview = !state.png && state.sounds ? createSoundPreviews(state.sounds) : null;
  resetDevOverlays(ctx);
  ctx.viewer.orbit.detachInput();
  ctx.viewer.clearContent(new THREE.Scene(), soundPreview?.dispose ?? (() => {}));
  ctx.viewer.viewport.setPaused(true);
  ctx.viewer.renderNow(0);
  ctx.activeRefs = state.inspectRefs;
  renderInspectSelection(ctx.dom, state.inspectRefs[0] ?? null);
  ctx.dom.preview2d.style.display = 'flex';
  if (state.png) {
    const img = el('img', undefined, {
      width: '256px',
      imageRendering: state.spriteFilter === 'nearest' ? 'pixelated' : 'auto',
      cursor: 'pointer',
    });
    img.src = `data:image/png;base64,${state.png}`;
    img.onclick = () => renderInspectSelection(ctx.dom, ctx.activeRefs[0] ?? null);
    ctx.dom.preview2d.appendChild(img);
  } else if (soundPreview) {
    ctx.dom.preview2d.appendChild(soundPreview.element);
  }
};

const mountModelContent = async (
  ctx: ViewerContext,
  state: DevViewerState,
  token: number,
  loaders: SceneMountLoaders,
): Promise<void> => {
  const doc = state.document!;
  const loadModelGlbScene = loaders.loadModel;
  const model = await loadModelGlbScene(doc, {
    showSkeleton: true,
    showTextures: true,
    showWireframe: false,
    preservePartNodes: true,
    ...(state.glbMeta ? { glbMeta: state.glbMeta } : {}),
  });
  if (!ctx.viewer.isCurrentLoad(token)) return model.dispose();
  const bounds = computeRenderedSceneBounds(model.root);
  const scene = new THREE.Scene();
  const shadow = createGroundContactShadow(bounds, { studioStage: true });
  scene.add(shadow.object);
  const spec: CommitAssetSpec = {
    scene,
    root: model.root,
    domain: 'model',
    ...(bounds.isEmpty() ? {} : { bounds }),
    look: model.look,
    animations: model.clips,
    animationRoot: model.gltfRoot,
    previewClip: resolveBuildReviewClip(doc)?.name ?? null,
    dispose: () => (shadow.dispose(), model.dispose()),
  };
  commit3d(ctx, state.inspectRefs, spec, [...model.selectable], true);
};

const mountStructureOrVfx = async (
  ctx: ViewerContext,
  state: DevViewerState,
  token: number,
  loaders: SceneMountLoaders,
): Promise<void> => {
  if (state.structure) {
    const handle = await loaders.buildStructure(state.structure, { dioramaBase: true });
    if (!ctx.viewer.isCurrentLoad(token)) return handle.dispose();
    const scene = new THREE.Scene();
    const selectable = collectMeshes(handle.root);
    const disposeProxies = addStructurePickBoxes(state.inspectRefs, selectable, scene);
    const spec: CommitAssetSpec = {
      scene,
      root: handle.root,
      domain: 'structure',
      look: handle.look,
      dispose: () => (disposeProxies(), handle.dispose()),
    };
    return commit3d(ctx, state.inspectRefs, spec, selectable);
  }
  const vfx = state.vfx!;
  const group = await loaders.loadVfx(vfx.glb);
  if (!ctx.viewer.isCurrentLoad(token)) return group.dispose();
  const externalTimeline = {
    name: group.clips[0]?.name || 'vfx',
    duration: vfx.durationSeconds,
    loop: vfx.loop === 'loop',
    poseAt: (t: number) => group.poseAt(t),
  };
  const spec: CommitAssetSpec = {
    root: group.root,
    domain: 'vfx',
    look: vfx.look,
    externalTimeline,
    dispose: () => group.dispose(),
  };
  commit3d(ctx, state.inspectRefs, spec, collectMeshes(group.root), false);
};

/** Invalidates in-flight loads and releases the committed preview's resources. */
export const disposeDevViewer = (ctx: ViewerContext): void => {
  resetDevOverlays(ctx);
  ctx.viewer.dispose();
};

const applyViewerState = async (
  ctx: ViewerContext,
  state: DevViewerState,
  token: number,
  loaders: SceneMountLoaders = DEFAULT_LOADERS,
): Promise<void> => {
  if (!ctx.viewer.isCurrentLoad(token)) return;
  ctx.dom.titleEl.textContent = `${state.entry} (${state.kind})`;
  const delta =
    state.auditDelta !== null ? ` (${state.auditDelta >= 0 ? '+' : ''}${state.auditDelta})` : '';
  ctx.dom.auditEl.textContent = `Audit: ${state.auditScore !== null ? `${state.auditScore}${delta}` : '-'}`;
  renderEntrySelect(ctx.dom, state.products, state.selected);
  renderDiagnostics(ctx.dom, state.diagnostics);
  if (!state.ok) return;
  if (state.document) return mountModelContent(ctx, state, token, loaders);
  if (state.structure || state.vfx) return mountStructureOrVfx(ctx, state, token, loaders);
  mount2dContent(ctx, state);
};

/** Creates a monotonic generation-guarded refresh runner shared by initial load and SSE updates. */
export const createDevViewerRefresher =
  (ctx: ViewerContext, deps: DevViewerRefreshDeps): (() => Promise<void>) =>
  async (): Promise<void> => {
    const { token, isCurrent } = ctx.viewer.beginLoad();
    const state = await deps.fetchState();
    if (!state || !isCurrent()) return;
    const requested = deps.resolveEntryIntent(state.selected);
    if (requested && (await deps.selectEntry(requested))) return;
    if (!isCurrent()) return;
    deps.syncEntryParam(state.selected || null);
    await applyViewerState(ctx, state, token, deps.loaders);
  };
