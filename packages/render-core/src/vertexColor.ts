import * as THREE from 'three';

/**
 * The only place render-core hands vertex colors to three.js. three's working space is
 * linear, and engine-core writes COLOR_0 (albedo tint x occlusion, never light) in linear
 * space, so the values pass through without any transfer function.
 */
export const applyVertexColors = (
  geometry: THREE.BufferGeometry,
  colors: readonly number[],
): void => {
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
};
