import { linearVertexColors } from '../../../../textures/vertexColor';
import { buildArchGeometry, buildArchLod1Geometry } from './worldArchMesh';
import { buildProceduralPropBundle, type PropGeometry } from './worldPropVoxels';

type StaticPropItem = {
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly rotationY: number;
  readonly scale: number;
  readonly scaleVec?: readonly [number, number, number];
};

const HERO_FURNITURE = new Set([
  'market_stall',
  'village_bench',
  'village_lantern',
  'village_signpost',
  'village_well',
  'village_fountain',
  'village_hearth',
]);

/** Resolves trunk, optional foliage, and optional architectural LOD1 geometry for a scatter asset. */
export const resolvePropBundle = (asset: string) => {
  const arch = buildArchGeometry(asset);
  if (arch) return { trunk: arch, foliage: null, lod1: buildArchLod1Geometry(asset) };
  const b = buildProceduralPropBundle(asset);
  return { trunk: b.trunk, foliage: b.foliage, lod1: null };
};

/** Merges static low-priority village furniture props into one chunk-local mesh to cap draw calls. */
export const mergeStaticFurnitureGroup = (items: readonly StaticPropItem[]): PropGeometry => {
  const pos: number[] = [];
  const nrm: number[] = [];
  const uv: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  for (const inst of items) {
    const g = resolvePropBundle(inst.asset).trunk;
    const baseV = pos.length / 3;
    const [c, s] = [Math.cos(inst.rotationY), Math.sin(inst.rotationY)];
    const [sx, sy, sz] = inst.scaleVec ?? [inst.scale, inst.scale, inst.scale];
    for (let i = 0; i < g.positions.length; i += 3) {
      const [lx, ly, lz] = [
        g.positions[i]! * sx,
        g.positions[i + 1]! * sy,
        g.positions[i + 2]! * sz,
      ];
      pos.push(
        inst.position[0] + lx * c + lz * s,
        inst.position[1] + ly,
        inst.position[2] - lx * s + lz * c,
      );
      const [nx, nz] = [g.normals[i]!, g.normals[i + 2]!];
      nrm.push(nx * c + nz * s, g.normals[i + 1]!, -nx * s + nz * c);
    }
    for (let i = 0; i < g.uvs.length; i += 1) uv.push(g.uvs[i]!);
    for (let i = 0; i < g.colors.values.length; i += 1) col.push(g.colors.values[i]!);
    for (let i = 0; i < g.indices.length; i += 1) idx.push(baseV + g.indices[i]!);
  }
  return {
    positions: pos,
    normals: nrm,
    uvs: uv,
    colors: linearVertexColors(col, 4),
    indices: idx,
  };
};

/** Splits scatter asset keys into GPU-instanced groups vs. singleton furniture within budget. */
export const partitionScatterKeys = (
  byAsset: ReadonlyMap<string, readonly StaticPropItem[]>,
  maxLod0Draws: number,
): { readonly instancedKeys: readonly string[]; readonly batchedKeys: readonly string[] } => {
  const keys = [...byAsset.keys()].sort();
  const isFurniture = (k: string) => k.startsWith('village_') || k === 'market_stall';
  const singletonFurniture = keys
    .filter((k) => isFurniture(k) && (byAsset.get(k)?.length ?? 0) <= 1)
    .sort((a, b) =>
      HERO_FURNITURE.has(a) === HERO_FURNITURE.has(b)
        ? a.localeCompare(b)
        : HERO_FURNITURE.has(a)
          ? -1
          : 1,
    );
  const repeatedKeys = keys.filter((k) => !isFurniture(k) || (byAsset.get(k)?.length ?? 0) > 1);
  const needBatch = keys.length > maxLod0Draws && singletonFurniture.length > 1;
  const keepSingleton = needBatch
    ? Math.max(0, maxLod0Draws - repeatedKeys.length - 1)
    : singletonFurniture.length;
  return {
    instancedKeys: needBatch
      ? [...repeatedKeys, ...singletonFurniture.slice(0, keepSingleton)].sort()
      : keys,
    batchedKeys: needBatch ? singletonFurniture.slice(keepSingleton) : [],
  };
};
