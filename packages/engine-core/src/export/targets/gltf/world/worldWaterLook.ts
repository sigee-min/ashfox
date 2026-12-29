import { clamp01 } from '@ashfox/internal-contracts';
import { WORLD_WATER_TUNING } from '../../../../settings';
import { WORLD_WATER_DEFAULT_SETTINGS } from '../../../../../../../packages/library/sdk/spec/water';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import {
  applyUvTransformMaterial,
  type GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import type { GreedyMeshBuffers } from './worldBuffer';
import { waterPlanarUvs } from './waterUv';

const attenuatedWaterStream = (
  stream: readonly number[] | undefined,
  vCount: number,
): readonly number[] | undefined =>
  stream && stream.length === vCount && stream.some((v) => v < 0.999) ? stream : undefined;

/** Compiles a water primitive: POSITION, NORMAL, TEXCOORD_0, TEXCOORD_1, _WATER_DEPTH, _WATER_CASCADE, optional _SKY_EDGE. */
export const compileWaterPrimitive = (
  writer: GltfBinaryWriter,
  buf: GreedyMeshBuffers,
  material: number,
  bounds: PositionBounds,
  materials: GltfMaterial[],
): GltfPrimitive => {
  const rawUvs = waterPlanarUvs(buf.positions, buf.normals, buf.uvs);
  const vCount = buf.positions.length / 3;
  const skyAccess = attenuatedWaterStream(buf.skyAccess, vCount);
  const skyExposure = attenuatedWaterStream(buf.skyExposure, vCount) ?? skyAccess;
  return compileQuantizedGltfPrimitive(
    writer,
    buf.positions,
    buf.normals,
    rawUvs,
    buf.indices,
    bounds,
    (uvTransform) => applyUvTransformMaterial(materials, material, uvTransform) ?? material,
    undefined,
    () => true,
    buf.uv1?.length ? buf.uv1 : undefined,
    skyAccess,
    skyExposure,
    undefined,
    undefined,
    undefined,
    undefined,
    1,
    {
      depth: buf.depth?.length ? buf.depth : undefined,
      cascade: buf.cascade?.length === buf.positions.length ? buf.cascade : undefined,
    },
  );
};

/**
 * Default regional water material: dielectric (metallic 0, IOR 1.333), blended, double-sided.
 * Water carries no vertex colour or baked shade; engines derive depth tint and analytic ripples.
 */
export const buildWaterMaterial = (): GltfMaterial => ({
  name: 'world_water',
  pbrMetallicRoughness: {
    baseColorFactor: [
      ...WORLD_WATER_TUNING.baseColor,
      Math.round(clamp01(0.99 - WORLD_WATER_DEFAULT_SETTINGS.clarity * 0.3) * 1000) / 1000,
    ],
    metallicFactor: 0,
    roughnessFactor: WORLD_WATER_TUNING.roughness,
  },
  alphaMode: 'BLEND',
  doubleSided: true,
  extras: { ashfoxWater: {} },
});
