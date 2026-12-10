import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import { computeRenderedSceneBounds } from '../../../../library/sdk/three/adapters/v185';
import { loadModelGlbScene, type ModelGlbMetaOptions } from '../glbModel';
import { buildStructureScene, type StructureObservationPayload } from '../glbStruct';
import { loadVfxGlbScene, type VfxObservationPayload } from '../glbVfx';
import {
  addViewportLighting,
  applyStudioEnvironmentTarget,
  createGroundContactShadow,
  createViewportEnvironment,
  disposeViewportLighting,
  fitDirectionalShadowBounds,
} from '../viewportEnvironment';
import type { DevInspectRef, DevViewerState, ViewerContext } from './contract';
import { el, renderInspectSelection } from './dom';
import { clearSelectionHighlight, frameOrbitToRoot, resizeViewport } from './orbit';
import { attachVfxPlayback, createSoundPreviews, mountClipPlayback } from './playback';

export interface SceneMountLoaders {
  readonly loadModel: typeof loadModelGlbScene;
  readonly buildStructure: typeof buildStructureScene;
  readonly loadVfx: typeof loadVfxGlbScene;
}

const DEFAULT_SCENE_LOADERS: SceneMountLoaders = {
  loadModel: loadModelGlbScene,
  buildStructure: buildStructureScene,
  loadVfx: loadVfxGlbScene,
};

/** Returns true iff `token` is still the active non-disposed load generation on `ctx`. */
export const isCurrentLoad = (ctx: ViewerContext, token: number): boolean =>
  !ctx.disposed && ctx.loadToken === token;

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
    const geometry = new THREE.BoxGeometry(sx, sy, sz);
    const material = new THREE.MeshBasicMaterial({ visible: false });
    const proxy = new THREE.Mesh(geometry, material);
    proxy.position.set(
      ref.position[0] + sx / 2,
      ref.position[1] + sy / 2,
      ref.position[2] + sz / 2,
    );
    proxy.userData.inspectRef = ref;
    group.add(proxy);
    selectable.push(proxy);
    disposables.push(geometry, material);
  }
  return () => {
    for (const item of disposables) item.dispose();
  };
};

/** Configure scene background, IBL environment target, and viewport key/fill/rim lighting. */
const setupSceneLighting = (
  scene: THREE.Scene,
  environmentTarget: THREE.WebGLRenderTarget,
  twilight = false,
): (() => void) => {
  const env = createViewportEnvironment(twilight ? 'evening' : 'studio');
  scene.background = env.background;
  applyStudioEnvironmentTarget(scene, environmentTarget);
  addViewportLighting(scene);
  return () => {
    disposeViewportLighting(scene);
    env.dispose();
  };
};

/** Disposes the committed preview and resets its scene and overlay controls. */
export const disposeActiveScene = (ctx: ViewerContext): void => {
  clearSelectionHighlight(ctx);
  ctx.disposeActive();
  ctx.disposeActive = () => {};
  ctx.disposeSceneLighting();
  ctx.disposeSceneLighting = () => {};
  ctx.tick = null;
  ctx.dom.playback.replaceChildren();
  ctx.dom.preview2d.replaceChildren();
  ctx.dom.preview2d.style.display = 'none';
  ctx.selectable = [];
  ctx.activeRefs = [];
  renderInspectSelection(ctx.dom, null);
};

const commitScene = (
  ctx: ViewerContext,
  scene: THREE.Scene,
  disposeLighting: () => void,
  disposeActive: () => void,
  inspectRefs: readonly DevInspectRef[],
): void => {
  disposeActiveScene(ctx);
  ctx.activeScene = scene;
  ctx.disposeSceneLighting = disposeLighting;
  ctx.disposeActive = disposeActive;
  ctx.activeRefs = inspectRefs;
  renderInspectSelection(ctx.dom, inspectRefs[0] ?? null);
};

/** Mount a 2D sprite/world PNG or the playable sound variants in the overlay container. */
export const mount2dContent = (ctx: ViewerContext, state: DevViewerState): void => {
  const scene = new THREE.Scene();
  const soundPreview = !state.png && state.sounds ? createSoundPreviews(state.sounds) : null;
  const disposeLighting = setupSceneLighting(scene, ctx.environmentTarget);
  commitScene(ctx, scene, disposeLighting, soundPreview?.dispose ?? (() => {}), state.inspectRefs);
  ctx.dom.preview2d.style.display = 'flex';
  if (state.png) {
    const img = el('img', undefined, {
      width: '256px',
      imageRendering: 'pixelated',
      cursor: 'pointer',
    });
    img.src = `data:image/png;base64,${state.png}`;
    img.onclick = () => renderInspectSelection(ctx.dom, ctx.activeRefs[0] ?? null);
    ctx.dom.preview2d.appendChild(img);
  } else if (soundPreview) {
    ctx.dom.preview2d.appendChild(soundPreview.element);
  }
  resizeViewport(ctx);
};

/** Mount a canonical compiled VFX `.glb` playing on the capture evaluator's timeline. */
export const mountVfxContent = async (
  ctx: ViewerContext,
  vfx: VfxObservationPayload,
  inspectRefs: readonly DevInspectRef[],
  token: number,
  loaders: SceneMountLoaders = DEFAULT_SCENE_LOADERS,
): Promise<void> => {
  const group = await loaders.loadVfx(vfx.glb);
  if (!isCurrentLoad(ctx, token)) {
    group.dispose();
    return;
  }
  const scene = new THREE.Scene();
  const disposeLighting = setupSceneLighting(scene, ctx.environmentTarget);
  scene.add(group.root);
  const selectable: THREE.Object3D[] = [];
  group.root.traverse((o) => {
    if (o instanceof THREE.Mesh) selectable.push(o);
  });
  commitScene(ctx, scene, disposeLighting, () => group.dispose(), inspectRefs);
  ctx.selectable = selectable;
  attachVfxPlayback(ctx, vfx, group);
  frameOrbitToRoot(group.root, ctx.orbit);
  resizeViewport(ctx);
};

/** Mount a canonical compiled `.glb` 3D model document with ground contact shadow and shadow bounds. */
export const mountModelContent = async (
  ctx: ViewerContext,
  doc: ProjectDocument,
  inspectRefs: readonly DevInspectRef[],
  token: number,
  loaders: SceneMountLoaders = DEFAULT_SCENE_LOADERS,
  glbMeta?: ModelGlbMetaOptions,
): Promise<void> => {
  const loadModelGlbScene = loaders.loadModel;
  const model = await loadModelGlbScene(doc, {
    showSkeleton: true,
    showTextures: true,
    showWireframe: false,
    preservePartNodes: true,
    ...(glbMeta ? { glbMeta } : {}),
  });
  if (!isCurrentLoad(ctx, token)) {
    model.dispose();
    return;
  }
  const scene = new THREE.Scene();
  const disposeLighting = setupSceneLighting(scene, ctx.environmentTarget);
  const bounds = computeRenderedSceneBounds(model.root);
  fitDirectionalShadowBounds(scene, bounds);
  const groundShadow = createGroundContactShadow(bounds, { studioStage: true });
  scene.add(groundShadow.object, model.root);
  commitScene(
    ctx,
    scene,
    disposeLighting,
    () => {
      groundShadow.dispose();
      model.dispose();
    },
    inspectRefs,
  );
  ctx.selectable = [...model.selectable];
  mountClipPlayback(ctx, doc, model);
  frameOrbitToRoot(model.root, ctx.orbit);
  resizeViewport(ctx);
};

/** Mount a compiled structure scene and attach invisible inspect pick proxies. */
export const mountStructureContent = async (
  ctx: ViewerContext,
  structure: StructureObservationPayload,
  inspectRefs: readonly DevInspectRef[],
  token: number,
  loaders: SceneMountLoaders = DEFAULT_SCENE_LOADERS,
): Promise<void> => {
  const handle = await loaders.buildStructure(structure, { dioramaBase: true });
  if (!isCurrentLoad(ctx, token)) {
    handle.dispose();
    return;
  }
  const scene = new THREE.Scene();
  const disposeLighting = setupSceneLighting(scene, ctx.environmentTarget);
  scene.add(handle.root);
  const selectable: THREE.Object3D[] = [];
  handle.root.traverse((o) => {
    if (o instanceof THREE.Mesh) selectable.push(o);
  });
  const disposeProxies = addStructurePickBoxes(inspectRefs, selectable, scene);
  commitScene(
    ctx,
    scene,
    disposeLighting,
    () => {
      disposeProxies();
      handle.dispose();
    },
    inspectRefs,
  );
  ctx.selectable = selectable;
  frameOrbitToRoot(handle.root, ctx.orbit);
  resizeViewport(ctx);
};
