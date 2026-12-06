import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import { computeRenderedSceneBounds } from '../../../../library/sdk/three/v185/bounds';
import { loadModelGlbScene } from '../glbModel';
import { buildStructureScene, type StructureObservationPayload } from '../glbStruct';
import type { VfxObservationPayload } from '../glbVfx';
import {
  addViewportLighting,
  applyStudioEnvironmentTarget,
  createGroundContactShadow,
  createViewportEnvironment,
  fitDirectionalShadowBounds,
} from '../viewportEnvironment';
import type { DevInspectRef, DevViewerState, ViewerContext } from './contract';
import { el, renderInspectSelection } from './dom';
import { frameOrbitToRoot, resizeViewport } from './orbit';
import { mountClipPlayback, mountSoundPreviews, mountVfxPlayback } from './playback';

const addStructurePickBoxes = (
  refs: readonly DevInspectRef[],
  selectable: THREE.Object3D[],
  group: THREE.Object3D,
): void => {
  for (const ref of refs) {
    if (!ref.position || !ref.dims) continue;
    const [sx, sy, sz] = ref.dims;
    if (sx <= 0 || sy <= 0 || sz <= 0) continue;
    const proxy = new THREE.Mesh(
      new THREE.BoxGeometry(sx, sy, sz),
      new THREE.MeshBasicMaterial({ visible: false }),
    );
    proxy.position.set(
      ref.position[0] + sx / 2,
      ref.position[1] + sy / 2,
      ref.position[2] + sz / 2,
    );
    proxy.userData.inspectRef = ref;
    group.add(proxy);
    selectable.push(proxy);
  }
};

/** Configure scene background, IBL environment target, and viewport key/fill/rim lighting. */
export const setupSceneLighting = (
  scene: THREE.Scene,
  environmentTarget: THREE.WebGLRenderTarget,
  twilight = false,
): void => {
  const env = createViewportEnvironment(twilight ? 'evening' : 'studio');
  scene.background = env.background;
  applyStudioEnvironmentTarget(scene, environmentTarget);
  addViewportLighting(scene);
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
): Promise<void> => {
  ctx.dom.preview2d.style.display = 'none';
  const group = await mountVfxPlayback(ctx, vfx);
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
): Promise<void> => {
  ctx.dom.preview2d.style.display = 'none';
  const model = await loadModelGlbScene(doc, {
    showSkeleton: true,
    showTextures: true,
    showWireframe: false,
    preservePartNodes: true,
  });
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
): Promise<void> => {
  ctx.dom.preview2d.style.display = 'none';
  const handle = await buildStructureScene(structure, { dioramaBase: true });
  ctx.activeScene.add(handle.root);
  handle.root.traverse((o) => {
    if (o instanceof THREE.Mesh) ctx.selectable.push(o);
  });
  addStructurePickBoxes(inspectRefs, ctx.selectable, ctx.activeScene);
  ctx.disposeActive = () => handle.dispose();
  frameOrbitToRoot(handle.root, ctx.orbit);
  resizeViewport(ctx);
};
