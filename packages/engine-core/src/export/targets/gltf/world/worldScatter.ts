import { windowNightLevel } from '../../../../../../../packages/library/sdk/spec/timeStages';
import type { TerrainTilePx } from '../../../../settings';
import type { sourceTable } from './surfaceRegistry';
import { SCATTER_WET_PROBE_Y } from '../../../../../../../packages/library/sdk/spec/wetness';
import {
  normalizePositionsWithBounds,
  type GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';

import { CHUNK_ATLAS_TEXTURE_INDICES, type ChunkAtlasTextureIndices } from './terrainMaterial';
import type { PropGeometry } from './worldModelProp';
import {
  collectStandingProps,
  resolvePlacedPropBundle,
  type InstancedWorldProp,
} from './worldScatterBatch';
import { type CompiledPropModels } from './propBundle';

export { collectStandingProps, type CompiledPropModels, type InstancedWorldProp };

/** Indices of the chunk's opaque `world_scatter` and self-lit `world_scatter_emissive` materials. */
export interface ScatterMaterialSlots {
  readonly solid: number;
  readonly surface: ReturnType<typeof sourceTable>;
  readonly tilePx: TerrainTilePx;
  /** `-1` when no prop in the chunk carries glow faces. */
  readonly emissive: number;
}

/** Fills `TEXCOORD_1` with `(skyExposure, 0)` per vertex — `0` extra GLB bytes over `zeroUv1`. */
export const uniformSkyExposureUv1 = (vertCount: number, skyExposure = 1): Float32Array => {
  const clamped = Number.isFinite(skyExposure) ? Math.min(1, Math.max(0, skyExposure)) : 1;
  const out = new Float32Array(vertCount * 2);
  for (let i = 0; i < vertCount; i += 1) out[i * 2] = clamped;
  return out;
};

/** Samples a placed scatter prop's baked sky-exposure in `[0, 1]` (`0` indoors, `1` open sky). */
export const samplePropSkyExposure = (
  inst: InstancedWorldProp,
  sampler?: (wx: number, wy: number, wz: number) => number,
): number => {
  if (!sampler) return 1;
  const [x, y, z] = inst.position;
  const raw = sampler(Math.fround(x), Math.fround(y) + SCATTER_WET_PROBE_Y, Math.fround(z));
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 1;
};

export const compilePropPrimitive = (
  writer: GltfBinaryWriter,
  geom: PropGeometry,
  surface: ScatterMaterialSlots['surface'],
  materialIdx: number,
  tilePx: TerrainTilePx,
  uv1?: Float32Array,
  bounds?: PositionBounds,
): GltfPrimitive => {
  const { cols, rows } = surface.draftSpec;
  const inset = 0.51 / tilePx;
  const uvs = new Array<number>(geom.uvs.length);
  for (let i = 0; i < geom.roles.length; i++) {
    const slot = surface.index(geom.roles[i]!);
    const u = inset + (1 - 2 * inset) * geom.uvs[2 * i]!;
    const v = inset + (1 - 2 * inset) * geom.uvs[2 * i + 1]!;
    uvs[2 * i] = ((slot % cols) + u) / cols;
    uvs[2 * i + 1] = (Math.floor(slot / cols) + v) / rows;
  }
  const tangents = computeOrthogonalTangents(geom.positions, geom.normals, uvs, geom.indices);
  return compileGltfPrimitive(
    writer,
    bounds ? normalizePositionsWithBounds(geom.positions, bounds) : geom.positions,
    geom.normals,
    uvs,
    undefined,
    Math.max(0, materialIdx),
    geom.indices,
    geom.colors,
    tangents,
    uv1 ?? uniformSkyExposureUv1(geom.positions.length / 3, 1),
    undefined,
    undefined,
    undefined,
    geom.faces && uv1 ? uv1.filter((_, i) => i % 2 === 0) : undefined,
    undefined,
    undefined,
    geom.faces?.edge,
    geom.faces?.st,
  );
};

export const instanceScale = (inst: InstancedWorldProp): readonly [number, number, number] =>
  inst.scaleVec ?? [inst.scale, inst.scale, inst.scale];

type LocalBox = readonly [number, number, number, number, number, number];

export const computeLocalPropBox = (
  inst: InstancedWorldProp,
  compiledModels: CompiledPropModels | undefined,
): LocalBox => {
  const { min, max } = resolvePlacedPropBundle(inst, compiledModels).bounds;
  return [min[0], min[1], min[2], max[0], max[1], max[2]];
};

const expandSingleInstanceBounds = (
  inst: InstancedWorldProp,
  box: LocalBox,
  min: [number, number, number],
  max: [number, number, number],
): void => {
  const [sx, sy, sz] = instanceScale(inst);
  const c = Math.cos(inst.rotationY);
  const s = Math.sin(inst.rotationY);
  const [tx, ty, tz] = inst.position;
  for (const lx of [box[0] * sx, box[3] * sx]) {
    for (const lz of [box[2] * sz, box[5] * sz]) {
      const wx = tx + lx * c + lz * s;
      const wz = tz - lx * s + lz * c;
      min[0] = Math.min(min[0], wx);
      max[0] = Math.max(max[0], wx);
      min[2] = Math.min(min[2], wz);
      max[2] = Math.max(max[2], wz);
    }
  }
  const halfRise = Math.abs(inst.riseY ?? 0) * 0.5;
  min[1] = Math.min(min[1], ty + box[1] * sy - halfRise);
  max[1] = Math.max(max[1], ty + box[4] * sy + halfRise);
};

/** Expands axis-aligned bounds to include all custom village/POI prop meshes. */
export const expandScatterBounds = (
  instances: readonly InstancedWorldProp[],
  min: [number, number, number],
  max: [number, number, number],
  compiledModels: CompiledPropModels | undefined,
): void => {
  for (const inst of instances) {
    expandSingleInstanceBounds(inst, computeLocalPropBox(inst, compiledModels), min, max);
  }
};

export const buildScatterMaterial = (
  atlas: ChunkAtlasTextureIndices = CHUNK_ATLAS_TEXTURE_INDICES,
): GltfMaterial => ({
  name: 'world_scatter',
  pbrMetallicRoughness: {
    baseColorTexture: { index: atlas.baseColor },
    metallicRoughnessTexture: { index: atlas.metallicRoughness },
    metallicFactor: 1,
    roughnessFactor: 1,
  },
  normalTexture: { index: atlas.normal, scale: 1 },
});

/**
 * Stage-driven emissive gain the SDK applies to `world_scatter_emissive`: lanterns, LED heads
 * and neon follow the canonical stage schedule (`windowNightLevel`), off at noon and full at night.
 */
const SCATTER_LAMP_PEAK_GLOW = 3.8;
const SCATTER_LAMP_GLOW = {
  night: SCATTER_LAMP_PEAK_GLOW * windowNightLevel('night'),
  golden_hour: SCATTER_LAMP_PEAK_GLOW * windowNightLevel('golden_hour'),
  dawn: SCATTER_LAMP_PEAK_GLOW * windowNightLevel('dawn'),
  noon: SCATTER_LAMP_PEAK_GLOW * windowNightLevel('noon'),
} as const;

/** Whether a placed prop carries self-lit emissive faces. */
export const hasScatterGlow = (
  inst: InstancedWorldProp,
  compiledModels: CompiledPropModels | undefined,
): boolean => (resolvePlacedPropBundle(inst, compiledModels).emissive?.indices.length ?? 0) > 0;

/**
 * The self-lit twin of `world_scatter`. It reuses the chunk atlas (the base-colour tile doubles
 * as the emissive map) and the vertex colours tint it, so no texture is added.
 */
export const buildScatterEmissiveMaterial = (
  atlas: ChunkAtlasTextureIndices = CHUNK_ATLAS_TEXTURE_INDICES,
): GltfMaterial => ({
  ...buildScatterMaterial(atlas),
  name: 'world_scatter_emissive',
  emissiveTexture: { index: atlas.baseColor },
  emissiveFactor: [1, 1, 1],
  extras: { ashfoxLampGlow: { ...SCATTER_LAMP_GLOW } },
});
