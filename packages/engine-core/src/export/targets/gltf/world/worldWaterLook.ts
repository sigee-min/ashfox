import { clamp01 } from '@ashfox/internal-contracts';
import type { ResolvedWater } from '../../../../../../../packages/library/sdk/spec/waterWire';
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

/**
 * Linear base colour and coverage. Water carries no vertex colour or baked shade: engines derive
 * depth tint from their own depth buffer, and this factor is only the neutral fallback.
 */
const WATER_BASE_COLOR: readonly [number, number, number, number] = [
  ...WORLD_WATER_TUNING.baseColor,
  WORLD_WATER_TUNING.baseAlphaFallback,
];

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

/** The water material: dielectric (metallic 0, IOR 1.333), blended; ripples are analytic in shaders. */
export const buildWaterMaterial = (
  body: ResolvedWater | undefined,
  flowSpeed: number | undefined,
  useBodyClarityAlpha: boolean,
  doubleSided = true,
  name = 'world_water',
  /** Absent: the vertices name their bodies. */
  bodyIndex?: number,
): GltfMaterial => {
  const alphaClarity =
    useBodyClarityAlpha && body ? body.clarity : WORLD_WATER_DEFAULT_SETTINGS.clarity;
  return {
    name,
    pbrMetallicRoughness: {
      baseColorFactor: [
        WATER_BASE_COLOR[0],
        WATER_BASE_COLOR[1],
        WATER_BASE_COLOR[2],
        Math.round(clamp01(0.99 - alphaClarity * 0.3) * 1000) / 1000,
      ],
      metallicFactor: 0,
      roughnessFactor: WORLD_WATER_TUNING.roughness,
    },
    alphaMode: 'BLEND',
    doubleSided,
    extras: {
      ashfoxWater: {
        ...(bodyIndex !== undefined ? { bodyIndex } : {}),
        ...(flowSpeed !== undefined ? { flowSpeed } : {}),
      },
    },
  };
};
