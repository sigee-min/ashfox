import type {
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldScatterInstance,
} from '../../../../compiler/world/contract';
import { linearVertexColors } from '../../../../textures/vertexColor';
import { buildArchGeometry, buildArchLod1Geometry } from './worldArchMesh';
import { buildProceduralPropBundle, type PropGeometry } from './worldPropVoxels';

export type InstancedWorldProp = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
> & {
  readonly scaleVec?: readonly [number, number, number];
};

export const poiToInstancedProps = (pois: readonly WorldCompiledPoi[]): InstancedWorldProp[] =>
  pois.map((p) => ({
    asset: p.asset,
    position: p.position,
    rotationY: (p.facingDeg * Math.PI) / 180,
    scale: p.scale,
  }));

export const villagePropsToInstancedProps = (
  settlements: readonly WorldCompiledSettlement[],
  inBox: (x: number, z: number) => boolean,
): InstancedWorldProp[] => {
  const out: InstancedWorldProp[] = [];
  for (const s of settlements) {
    for (const prop of s.village?.props ?? []) {
      if (!inBox(prop.position[0], prop.position[2])) continue;
      out.push({
        asset: prop.asset,
        position: prop.position,
        rotationY: (prop.facingDeg * Math.PI) / 180,
        scale: prop.scale,
      });
    }
  }
  return out;
};

export const archAssetForSynth = (
  palette: string,
  archetype: string,
  wallTintR: number,
): string => {
  const variant =
    archetype === 'civic_keep' || archetype === 'rural_homestead'
      ? 0
      : Math.round(wallTintR * 100) % 2;
  return `arch_${palette}_${archetype}_${variant}`;
};

export const pushFortInstances = (
  palette: string,
  fort: NonNullable<NonNullable<WorldCompiledSettlement['village']>['fortification']>,
  inBox: (x: number, z: number) => boolean,
  out: InstancedWorldProp[],
): void => {
  for (const w of fort.wallSegments) {
    const [mx, mz] = [(w.start[0] + w.end[0]) * 0.5, (w.start[1] + w.end[1]) * 0.5];
    if (!inBox(mx, mz)) continue;
    const [dx, dz] = [w.end[0] - w.start[0], w.end[1] - w.start[1]];
    out.push({
      asset: `arch_${palette}_fort_wall`,
      position: [mx, w.baseY, mz],
      rotationY: Math.atan2(-dz, dx),
      scale: 1,
      scaleVec: [Math.hypot(dx, dz), Math.max(4, w.topY - w.baseY), w.thickness],
    });
  }
  for (const t of fort.towers) {
    if (!inBox(t.pos[0], t.pos[1])) continue;
    out.push({
      asset: `arch_${palette}_fort_tower`,
      position: [t.pos[0], t.baseY, t.pos[1]],
      rotationY: 0,
      scale: 1,
      scaleVec: [t.radius * 2, Math.max(6, t.topY - t.baseY), t.radius * 2],
    });
  }
  for (const g of fort.gatehouses) {
    if (!inBox(g.pos[0], g.pos[1])) continue;
    out.push({
      asset: `arch_${palette}_fort_gate`,
      position: [g.pos[0], g.baseY, g.pos[1]],
      rotationY: (g.facingDeg * Math.PI) / 180,
      scale: 1,
      scaleVec: [g.portalWidth + 3.2, Math.max(8, g.topY - g.baseY), 4.4],
    });
  }
};

type StaticPropItem = InstancedWorldProp;

const HERO_FURNITURE = new Set([
  'market_stall',
  'village_bench',
  'village_lantern',
  'village_signpost',
  'village_well',
  'village_fountain',
  'village_hearth',
  'modern_streetlight',
  'modern_bench',
  'modern_planter',
  'modern_bollard',
]);

/** Resolves trunk, optional leaf-block crown, optional rim sprigs, and optional arch LOD1 geometry. */
export const resolvePropBundle = (asset: string) => {
  const arch = buildArchGeometry(asset);
  if (arch) {
    return {
      trunk: arch,
      leafBlocks: null,
      foliage: null,
      lod1: buildArchLod1Geometry(asset),
    };
  }
  const b = buildProceduralPropBundle(asset);
  return { trunk: b.trunk, leafBlocks: b.leafBlocks, foliage: b.foliage, lod1: null };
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
