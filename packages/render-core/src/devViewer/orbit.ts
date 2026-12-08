import * as THREE from 'three';
import { computeRenderedSceneBounds } from '../../../../library/sdk/three/v185/bounds';
import {
  computePlayableWorldBounds,
  type WorldMetaView,
} from '../../../../library/sdk/three/v185/helpers';
import type { DevInspectRef, OrbitState, ViewerContext } from './contract';
import { renderInspectSelection } from './dom';

/** Attach pointer drag, click picking, and wheel zoom orbit controls. */
export const attachOrbitControls = (
  domElement: HTMLElement,
  orbit: OrbitState,
  updateCam: () => void,
  onClick: (clientX: number, clientY: number) => void,
): void => {
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  domElement.addEventListener('pointerdown', (e) => {
    dragging = true;
    startX = lastX = e.clientX;
    startY = lastY = e.clientY;
  });
  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    orbit.theta -= (e.clientX - lastX) * 0.008;
    orbit.phi = Math.max(0.12, Math.min(Math.PI - 0.12, orbit.phi - (e.clientY - lastY) * 0.008));
    lastX = e.clientX;
    lastY = e.clientY;
    updateCam();
  });
  window.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    dragging = false;
    if (Math.hypot(e.clientX - startX, e.clientY - startY) < 5) onClick(e.clientX, e.clientY);
  });
  domElement.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      orbit.radius = Math.max(2, Math.min(240, orbit.radius * (e.deltaY > 0 ? 1.12 : 0.89)));
      updateCam();
    },
    { passive: false },
  );
};

const matchInspectRef = (
  hit: THREE.Intersection,
  refs: readonly DevInspectRef[],
): DevInspectRef | null => {
  const direct = hit.object.userData.inspectRef as DevInspectRef | undefined;
  if (direct) return direct;
  const nodeId = hit.object.userData.nodeId;
  if (typeof nodeId === 'string') {
    return (
      refs.find((r) => r.id === nodeId || r.symbol === nodeId || nodeId.endsWith(`/${r.id}`)) ??
      null
    );
  }
  return refs[0] ?? null;
};

/** Frame the orbit target and radius around `cameraSpawn` or playable bounds of `root`. */
export const frameOrbitToRoot = (root: THREE.Object3D, orbit: OrbitState): void => {
  const meta = (root.userData as { worldMeta?: WorldMetaView } | undefined)?.worldMeta;
  if (meta?.cameraSpawn) {
    const { position, target } = meta.cameraSpawn;
    orbit.target.set(target[0], target[1], target[2]);
    const dx = position[0] - target[0];
    const dy = position[1] - target[1];
    const dz = position[2] - target[2];
    const dist = Math.hypot(dx, dy, dz) || 1;
    orbit.radius = dist;
    orbit.theta = Math.atan2(dx, dz);
    orbit.phi = Math.acos(Math.max(-1, Math.min(1, dy / dist)));
    return;
  }
  const box = meta ? computePlayableWorldBounds(root) : computeRenderedSceneBounds(root);
  if (box.isEmpty()) return;
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  orbit.target.copy(sphere.center);
  orbit.radius = Math.max(4, sphere.radius * 2.5);
};

/** Synchronize the perspective camera from `ctx.orbit` and render the active scene. */
export const updateCameraView = (ctx: ViewerContext): void => {
  const sinPhi = Math.sin(ctx.orbit.phi);
  ctx.camera.position.set(
    ctx.orbit.target.x + ctx.orbit.radius * sinPhi * Math.sin(ctx.orbit.theta),
    ctx.orbit.target.y + ctx.orbit.radius * Math.cos(ctx.orbit.phi),
    ctx.orbit.target.z + ctx.orbit.radius * sinPhi * Math.cos(ctx.orbit.theta),
  );
  ctx.camera.lookAt(ctx.orbit.target);
  ctx.renderer.render(ctx.activeScene, ctx.camera);
};

/** Resize the renderer and camera aspect ratio to match the viewport container. */
export const resizeViewport = (ctx: ViewerContext): void => {
  const w = Math.max(1, ctx.dom.viewport.clientWidth);
  const h = Math.max(1, ctx.dom.viewport.clientHeight);
  ctx.camera.aspect = w / h;
  ctx.camera.updateProjectionMatrix();
  ctx.renderer.setSize(w, h);
  updateCameraView(ctx);
};

/** Removes and disposes any active selection bounding-box helper from the scene. */
export const clearSelectionHighlight = (ctx: ViewerContext): void => {
  if (!ctx.highlight) return;
  ctx.highlight.removeFromParent();
  ctx.highlight.dispose();
  ctx.highlight = null;
};

/** Raycast pointer coordinates against selectable objects and highlight the hit bounding box. */
export const pickAtPointer = (ctx: ViewerContext, clientX: number, clientY: number): void => {
  const rect = ctx.renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1,
  );
  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(ndc, ctx.camera);
  const hits = raycaster.intersectObjects(ctx.selectable, true);
  if (hits.length === 0) {
    if (ctx.highlight) {
      clearSelectionHighlight(ctx);
      renderInspectSelection(ctx.dom, ctx.activeRefs[0] ?? null);
      ctx.renderer.render(ctx.activeScene, ctx.camera);
    }
    return;
  }
  const hit = hits[0]!;
  renderInspectSelection(ctx.dom, matchInspectRef(hit, ctx.activeRefs));
  clearSelectionHighlight(ctx);
  ctx.highlight = new THREE.BoxHelper(hit.object, '#ffaa33');
  ctx.activeScene.add(ctx.highlight);
  ctx.renderer.render(ctx.activeScene, ctx.camera);
};
