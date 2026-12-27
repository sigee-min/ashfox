/**
 * What the passes beside the forward one read of a material that samples texture arrays: three cuts
 * a shadow out of `map` and `alphaMap` only, and the post G-buffer draws with programs of its own.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';
import type { SurfaceResponse } from '../../spec/surface';

/** How one layer takes rain. */
export interface ArraySurfaceLayer extends Partial<SurfaceResponse> {
  readonly patternScale?: number;
  readonly wet?: boolean;
  readonly triplanar?: boolean;
  readonly porosity?: number;
}

export interface ArraySurface {
  readonly base: THREE.Texture;
  readonly mr: THREE.Texture;
  readonly normal: THREE.Texture;
  readonly uvScale: number;
  readonly layers: readonly ArraySurfaceLayer[];
  /** The first layer the emissive factor of a material lights. */
  readonly glowFrom: number;
  /** What each layer emits, `packTerrainLayerEmission`. */
  readonly emission: Float32Array;
}

const surfaces = new WeakMap<THREE.Material, ArraySurface>();

export const setArraySurface = (material: THREE.Material, surface: ArraySurface): void =>
  void surfaces.set(material, surface);

export const getArraySurface = (material: THREE.Material): ArraySurface | undefined =>
  surfaces.get(material);

/** A clone of an array material samples the same arrays. */
export const copyArraySurface = (from: THREE.Material, to: THREE.Material): void => {
  const surface = surfaces.get(from);
  if (surface) surfaces.set(to, surface);
};

/** The surface of a see-through material, which a depth or distance program has to cut. */
export const getArrayCutout = (material: THREE.Material): ArraySurface | undefined =>
  material.alphaTest > 0 ? surfaces.get(material) : undefined;

/** For a depth or distance program: discards where the layer of a vertex lets light through. */
export const patchArrayCutout = (
  shader: THREE.WebGLProgramParametersWithUniforms,
  { base, uvScale, layers }: ArraySurface,
): void => {
  shader.uniforms.uAshfoxCutoutMap = { value: base };
  const scales = new Float32Array(256).fill(uvScale);
  layers.forEach((layer, i) => {
    scales[i] = uvScale * (layer.patternScale ?? 1);
  });
  shader.uniforms.uAshfoxCutoutUvScale = { value: scales };
  shader.vertexShader =
    'attribute uint ashfoxLayer;\nuniform vec4 uAshfoxCutoutUvScale[64];\nvarying vec3 vAshfoxCutout;\n' +
    shader.vertexShader.replace(
      '#include <uv_vertex>',
      '#include <uv_vertex>\nvAshfoxCutout = vec3(uv * uAshfoxCutoutUvScale[ashfoxLayer / 4u][ashfoxLayer % 4u], float(ashfoxLayer));',
    );
  shader.fragmentShader =
    'uniform sampler2DArray uAshfoxCutoutMap;\nvarying vec3 vAshfoxCutout;\n' +
    shader.fragmentShader.replace(
      '#include <alphamap_fragment>',
      '#include <alphamap_fragment>\ndiffuseColor.a *= texture(uAshfoxCutoutMap, vAshfoxCutout).a;',
    );
};
