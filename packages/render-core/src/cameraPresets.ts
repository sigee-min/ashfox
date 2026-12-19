import * as THREE from 'three';
import { computeRenderedSceneBounds } from '../../../packages/library/sdk/three/adapters/v185';
import {
  projectSignedViewFrame,
  type ProjectAxisVector,
  type ProjectForwardDirection,
  type ProjectSignedView,
} from '@ashfox/engine-core';

export type CameraMode = 'perspective' | 'native' | 'front' | 'left' | 'right' | 'top';

const CAMERA_TARGET = new THREE.Vector3(0, 16, 0);
const CAMERA_PADDING = 1.18;
/** `native` is gameplay framing; capture pixel dimensions stay independent. */
const NATIVE_GAMEPLAY_PADDING = 2.35;
const BOX_CORNER_SIGNS: readonly [number, number, number][] = [
  [-1, -1, -1],
  [1, -1, -1],
  [-1, 1, -1],
  [1, 1, -1],
  [-1, -1, 1],
  [1, -1, 1],
  [-1, 1, 1],
  [1, 1, 1],
];

const computeFrameDistance = (
  camera: THREE.PerspectiveCamera,
  width: number,
  height: number,
  depth: number,
  padding: number,
): number => {
  const verticalFov = THREE.MathUtils.degToRad(camera.fov);
  const horizontalFov = 2 * Math.atan(Math.tan(verticalFov / 2) * camera.aspect);
  const widthDistance = width / 2 / Math.tan(horizontalFov / 2);
  const heightDistance = height / 2 / Math.tan(verticalFov / 2);
  return Math.max(12, (Math.max(widthDistance, heightDistance) + depth / 2) * padding);
};

const resolveSubjectBounds = (
  subject: THREE.Object3D | THREE.Box3 | undefined,
): THREE.Box3 | null => {
  if (!subject) return null;
  if (subject instanceof THREE.Box3) return subject;
  const bounds = computeRenderedSceneBounds(subject);
  return bounds.isEmpty() ? null : bounds;
};

const spanAlong = (size: THREE.Vector3, axis: ProjectAxisVector): number =>
  Math.abs(axis[0]) * size.x + Math.abs(axis[1]) * size.y + Math.abs(axis[2]) * size.z;

const applyDirectionPose = (
  camera: THREE.PerspectiveCamera,
  up: readonly [number, number, number],
  direction: THREE.Vector3,
  target: THREE.Vector3,
  distance: number | undefined,
): THREE.Vector3 => {
  camera.up.set(up[0], up[1], up[2]);
  const dist = distance ?? direction.length() * 68;
  camera.far = Math.max(camera.far, Math.ceil(dist * 4));
  camera.position.copy(target).add(direction.multiplyScalar(dist));
  camera.lookAt(target);
  camera.updateProjectionMatrix();
  return target.clone();
};

export const applyCameraPreset = (
  camera: THREE.PerspectiveCamera,
  mode: CameraMode,
  object?: THREE.Object3D | THREE.Box3,
  forward: ProjectForwardDirection = 'north',
): THREE.Vector3 => {
  if (mode === 'front' || mode === 'left' || mode === 'right' || mode === 'top') {
    return applySignedProjectViewPreset(camera, mode === 'top' ? 'up' : mode, object, forward);
  }
  if (mode !== 'perspective' && mode !== 'native')
    throw new Error(`Unsupported camera mode: ${mode}`);
  const bounds = resolveSubjectBounds(object);
  const size = bounds?.getSize(new THREE.Vector3());
  return applyDirectionPose(
    camera,
    [0, 1, 0],
    new THREE.Vector3(41, 13, -52).normalize(),
    bounds?.getCenter(new THREE.Vector3()) ?? CAMERA_TARGET,
    size
      ? computeFrameDistance(
          camera,
          size.x,
          size.y,
          size.z,
          mode === 'native' ? NATIVE_GAMEPLAY_PADDING : CAMERA_PADDING,
        )
      : undefined,
  );
};

/** Applies one exact signed semantic view using the shared project frame. */
export const applySignedProjectViewPreset = (
  camera: THREE.PerspectiveCamera,
  view: ProjectSignedView,
  object?: THREE.Object3D | THREE.Box3,
  forward: ProjectForwardDirection = 'north',
): THREE.Vector3 => {
  const axes = projectSignedViewFrame(forward, view);
  const bounds = resolveSubjectBounds(object);
  const size = bounds?.getSize(new THREE.Vector3());
  return applyDirectionPose(
    camera,
    axes.cross,
    new THREE.Vector3(...axes.depth),
    bounds?.getCenter(new THREE.Vector3()) ?? CAMERA_TARGET,
    size
      ? computeFrameDistance(
          camera,
          spanAlong(size, axes.inline),
          spanAlong(size, axes.cross),
          spanAlong(size, axes.depth),
          CAMERA_PADDING,
        )
      : undefined,
  );
};

/** Frames an arbitrary world-space Box3 at explicit orbit angles and FOV. */
export const frameBoxAtAngles = (
  camera: THREE.PerspectiveCamera,
  bounds: THREE.Box3,
  azimuthDeg: number,
  elevationDeg: number,
  zoom = 1,
  fov = 42,
  padding = CAMERA_PADDING,
): THREE.Vector3 => {
  const target = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const a = THREE.MathUtils.degToRad(azimuthDeg);
  const e = THREE.MathUtils.degToRad(elevationDeg);
  const dir = new THREE.Vector3(
    Math.sin(a) * Math.cos(e),
    Math.sin(e),
    -Math.cos(a) * Math.cos(e),
  ).normalize();
  const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), dir).normalize();
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();
  camera.fov = fov;
  camera.up.set(0, 1, 0);
  const tanHalfV = Math.tan(THREE.MathUtils.degToRad(fov) / 2);
  const tanHalfH = tanHalfV * camera.aspect;
  const [hx, hy, hz] = [size.x / 2, size.y / 2, size.z / 2];
  let minDistance = 0;
  for (const [cx, cy, cz] of BOX_CORNER_SIGNS) {
    const [sx, sy, sz] = [cx * hx, cy * hy, cz * hz];
    const rx = sx * right.x + sy * right.y + sz * right.z;
    const ry = sx * up.x + sy * up.y + sz * up.z;
    const rz = sx * dir.x + sy * dir.y + sz * dir.z;
    minDistance = Math.max(
      minDistance,
      rz + Math.max(Math.abs(rx) / tanHalfH, Math.abs(ry) / tanHalfV),
    );
  }
  const distance = Math.max(4, minDistance * 1.15 * padding) / zoom;
  camera.near = 0.1;
  camera.far = Math.max(camera.far, Math.ceil(distance * 4), 256);
  camera.position.copy(target).add(dir.multiplyScalar(distance));
  camera.lookAt(target);
  camera.updateProjectionMatrix();
  return target;
};

/** Places the camera at eye level inside a room looking toward a focal target. */
export const applyEyeLevelCamera = (
  camera: THREE.PerspectiveCamera,
  eye: readonly [number, number, number],
  lookAt: readonly [number, number, number],
  fov = 65,
): void => {
  camera.fov = fov;
  camera.near = 0.08;
  camera.far = 160;
  camera.up.set(0, 1, 0);
  camera.position.set(eye[0], eye[1], eye[2]);
  camera.lookAt(lookAt[0], lookAt[1], lookAt[2]);
  camera.updateProjectionMatrix();
};
