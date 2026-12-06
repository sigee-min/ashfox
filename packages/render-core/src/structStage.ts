import * as THREE from 'three';

import type { StructureProduct } from '@ashfox/engine-core';
import { STRUCTURE_LIGHTING_PROFILES, applyStudioLightingProfile } from './viewportEnvironment';

type PlayableMeta = StructureProduct['playableMeta'];

const MAX_POINT_LIGHTS = 16;

/**
 * Adds bounded point lights from compiled light metadata plus an optional interior fill.
 */
export const appendWarmPointLights = (
  root: THREE.Group,
  playableMeta: PlayableMeta,
  options: {
    readonly twilight?: boolean;
    readonly interiorFill?: boolean;
    readonly clipY?: number;
  },
): void => {
  const scale = options.twilight ? 2.8 : options.interiorFill ? 1.65 : 1.15;
  const filtered = playableMeta.lights
    .filter((l) => options.clipY === undefined || l.position[1] < options.clipY + 0.5)
    .slice(0, MAX_POINT_LIGHTS);
  for (const light of filtered) {
    const point = new THREE.PointLight(
      light.color,
      Math.max(1.5, light.intensity) * scale,
      Math.max(6, light.radius),
      1.4,
    );
    point.position.set(light.position[0], light.position[1], light.position[2]);
    root.add(point);
  }
  if (options.interiorFill) {
    root.add(new THREE.HemisphereLight('#ffe5c2', '#4c3e34', 0.95));
  }
};

const updateCastingShadowLight = (
  child: THREE.DirectionalLight,
  center: THREE.Vector3,
  halfExtent: number,
): void => {
  if (child.shadow.mapSize.width !== 2048) {
    child.shadow.mapSize.set(2048, 2048);
    child.shadow.map?.dispose();
    child.shadow.map = null;
  }
  child.shadow.camera.left = -halfExtent;
  child.shadow.camera.right = halfExtent;
  child.shadow.camera.top = halfExtent;
  child.shadow.camera.bottom = -halfExtent;
  child.shadow.camera.near = 0.5;
  child.shadow.camera.far = Math.max(96, halfExtent * 4.5);
  child.shadow.bias = -0.0008;
  child.shadow.normalBias = 0.025;
  child.shadow.camera.updateProjectionMatrix();
  child.position
    .copy(center)
    .add(new THREE.Vector3(halfExtent * 0.65, halfExtent * 1.15, -halfExtent * 0.75));
  child.target.position.copy(center);
  child.target.updateMatrixWorld();
};

/** Creates a deep evening dusk gradient sky texture for twilight exterior renders. */
export const createTwilightSkyTexture = (): THREE.CanvasTexture => {
  const canvas = window.document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Sky canvas is unavailable.');
  const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
  grad.addColorStop(0, '#262b4f');
  grad.addColorStop(0.58, '#5d446c');
  grad.addColorStop(1, '#d98c58');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  return texture;
};

/**
 * Applies the selected structure lighting profile, then fits the key light's shadow frustum to
 * structures up to 96m.
 */
export const frameStructureShadows = (
  scene: THREE.Scene,
  bounds: THREE.Box3,
  twilight: boolean,
): void => {
  const sphere = bounds.getBoundingSphere(new THREE.Sphere());
  const halfExtent = Math.min(96, Math.max(8, sphere.radius * 1.15));
  applyStudioLightingProfile(
    scene,
    twilight ? STRUCTURE_LIGHTING_PROFILES.twilight : STRUCTURE_LIGHTING_PROFILES.day,
  );
  for (const child of scene.children) {
    if (child instanceof THREE.DirectionalLight && child.castShadow) {
      updateCastingShadowLight(child, sphere.center, halfExtent);
    }
  }
};
