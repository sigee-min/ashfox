import * as THREE from 'three';

const hasFlag = (value: object, flag: string): boolean => Reflect.get(value, flag) === true;

/** Dual-module safe `THREE.Mesh` guard (tolerates Node ESM/CJS `three` realms). */
export const isThreeMesh = (obj: THREE.Object3D): obj is THREE.Mesh =>
  obj instanceof THREE.Mesh || hasFlag(obj, 'isMesh');

/** Dual-module safe `THREE.SkinnedMesh` guard. */
export const isThreeSkinnedMesh = (obj: THREE.Object3D): obj is THREE.SkinnedMesh =>
  obj instanceof THREE.SkinnedMesh || hasFlag(obj, 'isSkinnedMesh');

/** Dual-module safe `THREE.InstancedMesh` guard. */
export const isThreeInstancedMesh = (obj: THREE.Object3D): obj is THREE.InstancedMesh =>
  obj instanceof THREE.InstancedMesh || hasFlag(obj, 'isInstancedMesh');

/** Dual-module safe `THREE.MeshStandardMaterial` guard. */
export const isThreeStandardMaterial = (mat: THREE.Material): mat is THREE.MeshStandardMaterial =>
  mat instanceof THREE.MeshStandardMaterial || hasFlag(mat, 'isMeshStandardMaterial');

/** Dual-module safe `THREE.Bone` guard. */
export const isThreeBone = (obj: THREE.Object3D): obj is THREE.Bone =>
  obj instanceof THREE.Bone || hasFlag(obj, 'isBone');

/** Dual-module safe `THREE.Texture` guard. */
export const isThreeTexture = (value: unknown): value is THREE.Texture =>
  value instanceof THREE.Texture ||
  (typeof value === 'object' && value !== null && hasFlag(value, 'isTexture'));
