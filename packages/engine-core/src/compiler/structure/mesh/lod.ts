import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import type { TextureAsset } from '../../../model/texture';
import { compareText } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../../model/compiled';
import { packStructureBatches } from './atlas';
import { emitStructureCrownBatch } from './structureCrown';
import { emitStructureTreeWood } from './structureTreeWood';
import { BatchStore, finalizeBatchDraft } from './batch';
import { describeBlockState, type BlockDescriptor } from '../tiles/blocks';
import type {
  StructureBakedMesh,
  StructureGrid,
  StructureLightingField,
  StructureLodLevels,
  StructurePropInstance,
} from '../contract';
import { DIRS6, northForwardInstanceYaw } from '../gridQuery';
import { buildExtMask, faceAxes, type LodCell, type LodCtx } from './lodContext';
import { emitNonFull, emitSlice } from './lodMesh';
import { cacheBlockState, type CachedBlockState } from './faceTexture';
import { isInsideEnclosedRoom } from '../weather/vertexWeather';

const buildInstances = (
  g: StructureGrid,
  l: StructureLightingField,
  m: Readonly<Record<string, CompiledModel>>,
  h: boolean,
) => {
  const out: StructurePropInstance[] = [];
  if (h) return out;
  const [w, _h, d] = g.size;
  const originY = g.originY ?? 0;
  for (const cp of g.customPlacements) {
    if (
      !m[cp.assetAlias] ||
      isInsideEnclosedRoom(g, cp.x, cp.y, cp.z) ||
      l.sky[(cp.y * d + cp.z) * w + cp.x]! < 64
    )
      continue;
    const translation: [number, number, number] = [
      cp.x - w / 2 + 0.5,
      cp.y + originY,
      cp.z - d / 2 + 0.5,
    ];
    out.push({
      assetKey: cp.assetAlias,
      translation,
      rotation: northForwardInstanceYaw(cp.facing),
    });
  }
  return out;
};

const packTier = (ctx: LodCtx, tileTextureCache?: Map<string, TextureAsset>) => {
  return ctx.horizon
    ? {
        batches: [...ctx.nonRep.values()]
          .filter((b) => b.indices.length > 0)
          .map((batch) => finalizeBatchDraft(batch, ctx.grid.originY ?? 0)),
        textures: {},
      }
    : packStructureBatches(
        ctx.full.batches,
        ctx.rep,
        ctx.nonRep.batches,
        ctx.grid,
        ctx.catalog,
        tileTextureCache,
      );
};
const buildTier = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  states: readonly CachedBlockState[],
  light: StructureLightingField,
  ext: Uint8Array,
  models: Readonly<Record<string, CompiledModel>>,
  horizon: boolean,
  tileTextureCache?: Map<string, TextureAsset>,
): StructureBakedMesh => {
  const ctx: LodCtx = {
    catalog,
    grid,
    descs,
    states,
    light,
    ext,
    full: new BatchStore(),
    rep: new Set(),
    nonRep: new BatchStore(),
    albedo: new Map(),
    horizon,
    from: [0, 0, 0],
    to: [0, 0, 0],
    uvs: new Array<number>(8),
    cols: new Array<number>(12),
  };
  let [raw, merged, other] = [0, 0, 0];
  for (const dir of DIRS6) {
    const [ax, uAx, vAx] = faceAxes(dir);
    const mask = new Array<LodCell | null>(grid.size[uAx] * grid.size[vAx]).fill(null);
    for (let s = 0; s < grid.size[ax]; s += 1) {
      const r = emitSlice(ctx, dir, s, mask);
      [raw, merged] = [raw + r.raw, merged + r.merged];
    }
  }
  const vol = grid.size[0] * grid.size[1] * grid.size[2];
  const vis = new Uint8Array(vol);
  for (let i = 0; i < vol; i += 1) other += emitNonFull(ctx, vis, i);
  const woodQuads = emitStructureTreeWood(
    grid,
    light,
    ctx.nonRep,
    horizon ? 2 : 1,
    grid.size[1],
    horizon,
    catalog,
  );
  const packed = packTier(ctx, tileTextureCache);
  const crown = emitStructureCrownBatch(catalog, grid, light, horizon ? 2 : 1);
  const allBatches = crown.batch ? [...packed.batches, crown.batch] : packed.batches;
  const sortedBatches = [...allBatches].sort(
    (a, b) => compareText(a.layer, b.layer) || compareText(a.textureId, b.textureId),
  );
  return {
    batches: sortedBatches,
    textures: crown.batch ? { ...packed.textures, ...crown.textures } : packed.textures,
    instances: buildInstances(grid, light, models, horizon),
    rawFaceCount: raw + other + woodQuads,
    mergedQuadCount: merged + other + woodQuads,
    trimCount: 0,
  };
};

export const buildStructureLodLevels = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lighting: StructureLightingField,
  customModels: Readonly<Record<string, CompiledModel>>,
  options?: {
    readonly descriptors?: readonly BlockDescriptor[];
    readonly tileTextureCache?: Map<string, TextureAsset>;
  },
): StructureLodLevels => {
  const descs = options?.descriptors ?? grid.states.map(describeBlockState);
  const states: CachedBlockState[] = grid.states.map(cacheBlockState);
  const ext = buildExtMask(grid, lighting);
  return {
    lod1: buildTier(
      catalog,
      grid,
      descs,
      states,
      lighting,
      ext,
      customModels,
      false,
      options?.tileTextureCache,
    ),
    lod2: buildTier(
      catalog,
      grid,
      descs,
      states,
      lighting,
      ext,
      customModels,
      true,
      options?.tileTextureCache,
    ),
  };
};
