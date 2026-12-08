import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import { computeRenderedSceneBounds } from '../../../../library/sdk/three/v185/bounds';
import { loadModelGlbScene } from '../glbModel';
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
import { frameOrbitToRoot, resizeViewport } from './orbit';
import { attachVfxPlayback, mountClipPlayback, mountSoundPreviews } from './playback';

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
export const setupSceneLighting = (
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

/** Mount a 2D sprite/world PNG or the playable sound variants in the overlay container. */
export const mount2dContent = (ctx: ViewerContext, state: DevViewerState): void => {
  ctx.dom.preview2d.style.display = 'flex';
  ctx.dom.preview2d.replaceChildren();
  if (state.png) {
    const img = el('img', undefined, {
      width: '256px',
      imageRendering: 'pixelated',
      cursor: 'pointer',
    });
    img.src = `data:image/png;base64,${state.png}`;
    img.onclick = () => renderInspectSelection(ctx.dom, ctx.activeRefs[0] ?? null);
    ctx.dom.preview2d.appendChild(img);
  } else if (state.sounds) {
    mountSoundPreviews(ctx, state.sounds);
  }
  ctx.disposeActive = () => {};
  resizeViewport(ctx);
};

/** Mount a canonical compiled VFX `.glb` playing on the capture evaluator's timeline. */
export const mountVfxContent = async (
  ctx: ViewerContext,
  vfx: VfxObservationPayload,
  token: number,
  loaders: SceneMountLoaders = DEFAULT_SCENE_LOADERS,
): Promise<void> => {
  const group = await loaders.loadVfx(vfx.glb);
  if (!isCurrentLoad(ctx, token)) {
    group.dispose();
    return;
  }
  ctx.dom.preview2d.style.display = 'none';
  attachVfxPlayback(ctx, vfx, group);
  ctx.activeScene.add(group.root);
  group.root.traverse((o) => {
    if (o instanceof THREE.Mesh) ctx.selectable.push(o);
  });
  ctx.disposeActive = () => group.dispose();
  frameOrbitToRoot(group.root, ctx.orbit);
  resizeViewport(ctx);
};

/** Mount a canonical compiled `.glb` 3D model document with ground contact shadow and shadow bounds. */
export const mountModelContent = async (
  ctx: ViewerContext,
  doc: ProjectDocument,
  token: number,
  loaders: SceneMountLoaders = DEFAULT_SCENE_LOADERS,
): Promise<void> => {
  const loadModelGlbScene = loaders.loadModel;
  const model = await loadModelGlbScene(doc, {
    showSkeleton: true,
    showTextures: true,
    showWireframe: false,
    preservePartNodes: true,
  });
  if (!isCurrentLoad(ctx, token)) {
    model.dispose();
    return;
  }
  ctx.dom.preview2d.style.display = 'none';
  const bounds = computeRenderedSceneBounds(model.root);
  fitDirectionalShadowBounds(ctx.activeScene, bounds);
  const groundShadow = createGroundContactShadow(bounds, { studioStage: true });
  ctx.activeScene.add(groundShadow.object, model.root);
  ctx.selectable = [...model.selectable];
  mountClipPlayback(ctx, doc, model);
  ctx.disposeActive = () => {
    groundShadow.dispose();
    model.dispose();
  };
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
  ctx.dom.preview2d.style.display = 'none';
  ctx.activeScene.add(handle.root);
  handle.root.traverse((o) => {
    if (o instanceof THREE.Mesh) ctx.selectable.push(o);
  });
  const disposeProxies = addStructurePickBoxes(inspectRefs, ctx.selectable, ctx.activeScene);
  ctx.disposeActive = () => {
    disposeProxies();
    handle.dispose();
  };
  frameOrbitToRoot(handle.root, ctx.orbit);
  resizeViewport(ctx);
};
