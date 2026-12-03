import * as THREE from 'three';

/**
 * The only place render-core hands vertex or instance colors to three.js. three's working
 * space is linear, and engine-core bakes structure vertex colors and instance light in
 * linear space, so the values pass through without any transfer function.
 */
export const applyVertexColors = (
  geometry: THREE.BufferGeometry,
  colors: readonly number[],
): void => {
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
};

/** Lowest instance light tint (linear, about sRGB 0.28) so unlit corners never read as black. */
const MIN_INSTANCE_LIGHT = 0.064;

export const applyInstanceTint = (
  mesh: THREE.InstancedMesh,
  index: number,
  lightRgb: readonly [number, number, number],
  scratch: THREE.Color,
): void => {
  scratch.setRGB(
    Math.max(MIN_INSTANCE_LIGHT, lightRgb[0]),
    Math.max(MIN_INSTANCE_LIGHT, lightRgb[1]),
    Math.max(MIN_INSTANCE_LIGHT, lightRgb[2]),
  );
  mesh.setColorAt(index, scratch);
};
