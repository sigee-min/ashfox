import { clamp01 } from '@ashfox/internal-contracts';
import type { ResolvedWater } from '../../../../../../../packages/library/sdk/spec/worldManifest';
import { WORLD_WATER_TUNING } from '../../../../settings';
import { WORLD_WATER_DEFAULT_SETTINGS } from '../../../../../../../packages/library/sdk/spec/water';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import {
  applyUvTransformMaterial,
  encodeQuantizedUvs,
  normalizePositionsWithBounds,
  type GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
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

/** Compiles a water primitive: POSITION, NORMAL, TEXCOORD_0, TEXCOORD_1, _WATER_DEPTH, _WATER_CASCADE, optional _SKY_EDGE. */
const attenuatedWaterStream = (
  stream: readonly number[] | undefined,
  vCount: number,
): readonly number[] | undefined =>
  stream && stream.length === vCount && stream.some((v) => v < 0.999) ? stream : undefined;

/** Wave length (m), amplitude (m), steepness and ripple slope of the water at a world point. */
export type WaterMotion = (
  x: number,
  y: number,
  z: number,
  marine: number,
) => readonly [number, number, number, number];

const waterMotionSampler = (motion: WaterMotion | undefined, bounds?: PositionBounds) =>
  motion
    ? (x: number, y: number, z: number, packed: number) =>
        motion(
          bounds ? bounds.center[0] + x * bounds.halfExtent[0] : x,
          bounds ? bounds.center[1] + y * bounds.halfExtent[1] : y,
          bounds ? bounds.center[2] + z * bounds.halfExtent[2] : z,
          packed - Math.floor(packed),
        )
    : undefined;

const compileWaterPrimitive = (
  writer: GltfBinaryWriter,
  buf: GreedyMeshBuffers,
  material: number,
  motion: WaterMotion | undefined,
  bounds?: PositionBounds,
  materials?: GltfMaterial[],
  matCache?: Map<string, number>,
): GltfPrimitive => {
  const rawUvs = waterPlanarUvs(buf.positions, buf.normals, buf.uvs);
  const uvResult = bounds ? encodeQuantizedUvs(rawUvs) : undefined;
  const matIdx =
    bounds && materials && uvResult?.transform
      ? (applyUvTransformMaterial(materials, material, uvResult.transform, matCache) ?? material)
      : material;
  const vCount = buf.positions.length / 3;
  const skyAccess = attenuatedWaterStream(buf.skyAccess, vCount);
  const skyExposure = attenuatedWaterStream(buf.skyExposure, vCount) ?? skyAccess;
  return compileGltfPrimitive(
    writer,
    bounds ? normalizePositionsWithBounds(buf.positions, bounds) : buf.positions,
    buf.normals,
    uvResult ? uvResult.normalizedUvs : rawUvs,
    undefined,
    matIdx,
    buf.indices,
    undefined,
    computeOrthogonalTangents(buf.positions, buf.normals, rawUvs, buf.indices),
    buf.uv1?.length ? buf.uv1 : undefined,
    buf.depth?.length ? buf.depth : undefined,
    buf.cascade?.length === buf.positions.length ? buf.cascade : undefined,
    skyAccess,
    skyExposure,
    undefined,
    undefined,
    undefined,
    undefined,
    waterMotionSampler(motion, bounds),
  );
};

/** One water body's share of a water buffer: a surface or a cascade primitive. */
export interface WaterBodySlice {
  readonly motion?: WaterMotion | undefined;
  readonly bodyIndex: number;
  readonly isCascade: boolean;
  readonly buf: GreedyMeshBuffers;
}

/** Per-body material presence summary for material slot allocation. */
export interface WaterBodyMaterialPlan {
  readonly bodyIndex: number;
  readonly hasSurface: boolean;
  readonly hasCascade: boolean;
}

/** Allocated glTF material indices for one water body (`-1` when absent). */
export interface WaterBodyMaterialIndices {
  readonly surface: number;
  readonly cascade: number;
}

/** Compiles per-body surface and cascade primitives using each body's allocated material indices. */
export const compileWaterBodyPrimitives = (
  writer: GltfBinaryWriter,
  slices: readonly WaterBodySlice[],
  bodyMats: ReadonlyMap<number, WaterBodyMaterialIndices>,
  bounds?: PositionBounds,
  materials?: GltfMaterial[],
  matCache?: Map<string, number>,
): GltfPrimitive[] => {
  const prims: GltfPrimitive[] = [];
  for (const s of slices) {
    const mats = bodyMats.get(s.bodyIndex);
    if (!mats) continue;
    const matIdx = s.isCascade ? (mats.cascade >= 0 ? mats.cascade : mats.surface) : mats.surface;
    if (matIdx >= 0) {
      prims.push(
        compileWaterPrimitive(writer, s.buf, matIdx, s.motion, bounds, materials, matCache),
      );
    }
  }
  return prims;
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

/** Glb document slots for the water material(s), appended after a document's own slots. */
interface WaterMaterialSlots {
  readonly materials: readonly {
    readonly bodyIndex: number;
    readonly surface?: GltfMaterial;
    readonly cascade?: GltfMaterial;
  }[];
}

/** Returns per-body analytic water material slots without any baked ripple texture. */
export const buildWaterMaterialSlots = (
  flowSpeed: number | undefined,
  useBodyClarityAlpha: boolean,
  resolvedBodies: readonly ResolvedWater[],
  bodies: readonly WaterBodyMaterialPlan[],
): WaterMaterialSlots => ({
  materials: bodies.map((b) => {
    const body = resolvedBodies[b.bodyIndex];
    return {
      bodyIndex: b.bodyIndex,
      ...(b.hasSurface
        ? {
            surface: buildWaterMaterial(
              body,
              flowSpeed,
              useBodyClarityAlpha,
              true,
              'world_water',
              b.bodyIndex,
            ),
          }
        : {}),
      ...(b.hasCascade
        ? {
            cascade: buildWaterMaterial(
              body,
              flowSpeed,
              useBodyClarityAlpha,
              false,
              'world_water_cascade',
              b.bodyIndex,
            ),
          }
        : {}),
    };
  }),
});

/** Appends the shared water slots to a document and records its primitive material indices. */
export const appendWaterMaterialIndices = (
  materials: GltfMaterial[],
  water: WaterMaterialSlots | null,
): ReadonlyMap<number, WaterBodyMaterialIndices> => {
  const indices = new Map<number, WaterBodyMaterialIndices>();
  for (const entry of water?.materials ?? []) {
    const surface = entry.surface ? materials.push(entry.surface) - 1 : -1;
    const cascade = entry.cascade ? materials.push(entry.cascade) - 1 : -1;
    indices.set(entry.bodyIndex, { surface, cascade });
  }
  return indices;
};
