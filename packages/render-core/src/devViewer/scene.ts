import * as THREE from 'three';
import type { CompiledVfx, ProjectDocument } from '@ashfox/engine-core';
import { waitForProjectionTextures } from '../captureSurface';
import { projectToThreeScene } from '../projection';
import { buildStructureScene, type StructureObservationPayload } from '../structureRender';
import { createVfxThreeGroup, evaluateVfxThreeGroup } from '../vfxRender';
import {
  STUDIO_ENVIRONMENT_INTENSITY,
  addViewportLighting,
  createGroundContactShadow,
  createViewportEnvironment,
  fitDirectionalShadowBounds,
} from '../viewportEnvironment';
import type { DevInspectRef, DevViewerState, ViewerContext } from './contract';
import { el, renderInspectSelection, renderWaveCanvas } from './dom';
import { frameOrbitToRoot, resizeViewport } from './orbit';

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
  scene.environment = environmentTarget.texture;
  scene.environmentIntensity = STUDIO_ENVIRONMENT_INTENSITY;
  addViewportLighting(scene);
};

/** Mount a 2D sprite PNG or sound waveform preview in the overlay container. */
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
  } else if (state.wave) {
    const canvas = renderWaveCanvas(state.wave);
    canvas.onclick = () => renderInspectSelection(ctx.dom, ctx.activeRefs[0] ?? null);
    ctx.dom.preview2d.appendChild(canvas);
  }
  ctx.disposeActive = () => {};
  resizeViewport(ctx);
};

/** Mount a compiled VFX group evaluated at a representative preview frame. */
export const mountVfxContent = (ctx: ViewerContext, vfx: CompiledVfx): void => {
  ctx.dom.preview2d.style.display = 'none';
  const group = createVfxThreeGroup(vfx);
  evaluateVfxThreeGroup(group, Math.max(0.05, vfx.durationSeconds * 0.35));
  ctx.activeScene.add(group.root);
  group.root.traverse((o) => {
    if (o instanceof THREE.Mesh) ctx.selectable.push(o);
  });
  ctx.disposeActive = () => group.dispose();
  frameOrbitToRoot(group.root, ctx.orbit);
  resizeViewport(ctx);
};

/** Mount a projected 3D model document with ground contact shadow and shadow bounds. */
export const mountModelContent = async (
  ctx: ViewerContext,
  doc: ProjectDocument,
): Promise<void> => {
  ctx.dom.preview2d.style.display = 'none';
  const proj = projectToThreeScene(doc, {
    assets: {},
    showSkeleton: true,
    showTextures: true,
    showWireframe: false,
  });
  await waitForProjectionTextures(proj, new AbortController().signal);
  proj.root.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(proj.root);
  fitDirectionalShadowBounds(ctx.activeScene, bounds);
  const groundShadow = createGroundContactShadow(bounds, { studioStage: true });
  ctx.activeScene.add(groundShadow.object, proj.root);
  ctx.selectable = [...proj.selectable];
  ctx.disposeActive = () => {
    groundShadow.dispose();
    proj.dispose();
  };
  frameOrbitToRoot(proj.root, ctx.orbit);
  resizeViewport(ctx);
};

/** Mount a compiled structure scene and attach invisible inspect pick proxies. */
export const mountStructureContent = async (
  ctx: ViewerContext,
  structure: StructureObservationPayload,
  inspectRefs: readonly DevInspectRef[],
): Promise<void> => {
  ctx.dom.preview2d.style.display = 'none';
  const handle = await buildStructureScene(
    structure,
    { dioramaBase: true },
    new AbortController().signal,
  );
  ctx.activeScene.add(handle.root);
  handle.root.traverse((o) => {
    if (o instanceof THREE.Mesh) ctx.selectable.push(o);
  });
  addStructurePickBoxes(inspectRefs, ctx.selectable, ctx.activeScene);
  ctx.disposeActive = () => handle.dispose();
  frameOrbitToRoot(handle.root, ctx.orbit);
  resizeViewport(ctx);
};
