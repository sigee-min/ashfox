import {
  appendDemotedFullBatch,
  appendPackedBatch,
  countMultiQuadSavings,
  finalizeMeshBatchBuffers,
  readableMeshBatch,
} from './atlasDemote';
import {
  type AtlasSubRect,
  buildPackedStructureAtlases,
  buildStructureTileTextures,
  isPaneTile,
  tileLayerKey,
} from './atlasSheet';
import { appendQuadBounds } from './atlasTiles';
import { type BatchDraft, createBatchDraft } from './batch';
import { type TextureAsset } from '../../../model/texture';
import type { AshfoxBlockSettings } from '../../../settings/index';
import { compareText } from '@ashfox/internal-contracts';
import type { BatchLayer, StructureBakedBatch, StructureGrid } from '../contract';
import type { BlockRenderLayer } from '../tiles';
import type { TrimProfileRegistry } from '../trim/profile';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';
import { baseTileId } from '../../../textures/surface/materials/shared';

const MAX_REPEATING_BATCHES = 9;

const MIN_REPEATING_QUAD_SAVINGS = 12;

const selectRepeatingBatchKeys = (
  fullBatches: Map<string, BatchDraft>,
  repeatingKeys: Set<string>,
): ReadonlySet<string> => {
  const ranked: { readonly key: string; readonly saved: number; readonly id: string }[] = [];
  for (const key of repeatingKeys) {
    const b = fullBatches.get(key);
    if (!b || b.indices.length === 0) continue;
    const saved = countMultiQuadSavings(b.uvs.subarray());
    if (saved >= MIN_REPEATING_QUAD_SAVINGS) ranked.push({ key, saved, id: b.textureId });
  }
  ranked.sort((a, b) => b.saved - a.saved || compareText(a.id, b.id));
  const selected = new Set<string>();
  for (let i = 0; i < Math.min(MAX_REPEATING_BATCHES, ranked.length); i += 1) {
    selected.add(ranked[i]!.key);
  }
  return selected;
};

interface AtlasTileEntry {
  readonly layer: BlockRenderLayer;
  readonly tileId: string;
  nonRepeating?: BatchDraft;
  repeat?: BatchDraft;
  readonly demoted: BatchDraft[];
}

const tileEntry = (
  byTile: Map<string, AtlasTileEntry>,
  layer: BlockRenderLayer,
  tileId: string,
) => {
  const key = tileLayerKey(layer, tileId);
  const existing = byTile.get(key);
  if (existing) return existing;
  const created: AtlasTileEntry = { layer, tileId, demoted: [] };
  byTile.set(key, created);
  return created;
};

const routeDemotedBatch = (
  b: BatchDraft,
  apart: (b: BatchDraft) => boolean,
  specialByKey: Map<string, BatchDraft>,
  atlasByTile: Map<string, AtlasTileEntry>,
): void => {
  if (!apart(b)) {
    tileEntry(atlasByTile, b.layer as BlockRenderLayer, b.tileId).demoted.push(b);
    return;
  }
  const spKey = `${b.layer}:${b.textureId}`;
  const dst = specialByKey.get(spKey) ?? createBatchDraft(b.layer, b.tileId, b.textureId);
  specialByKey.set(spKey, dst);
  appendDemotedFullBatch(dst, readableMeshBatch(b));
};

function collectNonRepeating(
  nonRepeatingBatches: Map<string, BatchDraft>,
  apart: (b: BatchDraft) => boolean,
  specialByKey: Map<string, BatchDraft>,
  atlasByTile: Map<string, AtlasTileEntry>,
) {
  for (const b of nonRepeatingBatches.values()) {
    if (b.indices.length === 0) continue;
    if (apart(b)) specialByKey.set(`${b.layer}:${b.textureId}`, b);
    else tileEntry(atlasByTile, b.layer as BlockRenderLayer, b.tileId).nonRepeating = b;
  }
}

const collectPackingPlan = (
  fullBatches: Map<string, BatchDraft>,
  promotedKeys: ReadonlySet<string>,
  bordered: (tile: string) => boolean,
  /** Whether a batch keeps the texture of its own tile. */
  apart: (b: BatchDraft) => boolean,
  nonRepeatingBatches: Map<string, BatchDraft>,
) => {
  const repeatingBatches: BatchDraft[] = [];
  const repeatingReqs: { readonly layer: BatchLayer; readonly tileId: string }[] = [];
  const specialByKey = new Map<string, BatchDraft>();
  const atlasByTile = new Map<string, AtlasTileEntry>();
  collectNonRepeating(nonRepeatingBatches, apart, specialByKey, atlasByTile);
  for (const [key, b] of fullBatches) {
    if (b.indices.length === 0) continue;
    if (!promotedKeys.has(key)) {
      routeDemotedBatch(b, apart, specialByKey, atlasByTile);
      continue;
    }
    if (!apart(b) && bordered(b.tileId)) {
      tileEntry(atlasByTile, b.layer as BlockRenderLayer, b.tileId).repeat = b;
    } else {
      repeatingBatches.push(b);
      repeatingReqs.push({ layer: b.layer, tileId: b.tileId });
    }
  }
  const activeSpecial = [...specialByKey.values()];
  for (const b of activeSpecial) repeatingReqs.push({ layer: b.layer, tileId: b.tileId });
  const atlasEntries = [...atlasByTile.values()].sort(
    (a, b) => compareText(a.layer, b.layer) || compareText(a.tileId, b.tileId),
  );
  return { repeatingBatches, repeatingReqs, activeSpecial, atlasEntries };
};

function appendAtlasEntry(dst: BatchDraft, entry: AtlasTileEntry, rect: AtlasSubRect) {
  if (entry.nonRepeating) appendPackedBatch(dst, readableMeshBatch(entry.nonRepeating), rect);
  for (const src of entry.demoted) appendDemotedFullBatch(dst, readableMeshBatch(src), rect);
  if (!entry.repeat) return;
  // Preserve tile order and the merged run until export needs non-repeating atlas UVs.
  const start = dst.indices.length / 6;
  const src = readableMeshBatch(entry.repeat);
  const localUvs = Array.from(src.uvs);
  // Opposite corners span both axes even on rotated faces. Fit the covered
  // tiles into one slot while retaining partial bands on the other axis.
  const uvs = localUvs.map((value, i) => {
    const opposite = localUvs[i ^ 4]!;
    const first = Math.floor(Math.min(value, opposite));
    const last = Math.ceil(Math.max(value, opposite));
    return (value - first) / Math.max(1, last - first);
  });
  appendPackedBatch(dst, { ...src, uvs }, rect);
  (dst.repeats ??= []).push({ start, end: dst.indices.length / 6, rect, localUvs });
}

const buildAtlasBatches = (
  atlasEntries: readonly AtlasTileEntry[],
  catalog: SurfaceCatalog,
  repeatingReqs: { readonly layer: BatchLayer; readonly tileId: string }[],
  blocks: AshfoxBlockSettings,
  tileTextureCache?: Map<string, TextureAsset>,
  atlasPrefix = 'struct_atlas',
  profiles?: TrimProfileRegistry,
) => {
  const source = (entry: AtlasTileEntry) => profiles?.tileSource(entry.tileId) ?? entry.tileId;
  const atlas = buildPackedStructureAtlases(
    atlasEntries.map((entry) => ({ layer: entry.layer, tileId: source(entry) })),
    catalog,
    blocks,
    atlasPrefix,
  );
  const atlasByLayer = new Map<BlockRenderLayer, BatchDraft>();
  for (const entry of atlasEntries) {
    const rect = atlas.rects.get(tileLayerKey(entry.layer, source(entry)))!;
    const dst = atlasByLayer.get(entry.layer) ?? createBatchDraft(entry.layer, rect.textureId);
    atlasByLayer.set(entry.layer, dst);
    appendAtlasEntry(dst, entry, rect);
  }
  const tileTextures = buildStructureTileTextures(repeatingReqs, catalog, blocks, tileTextureCache);
  return {
    atlasBatches: [...atlasByLayer.values()],
    textures: { ...atlas.textures, ...tileTextures },
  };
};

/** Packs non-repeating batches into layer atlases while preserving top repeating tile batches. */
export const packStructureBatches = (
  fullBatches: Map<string, BatchDraft>,
  repeatingKeys: Set<string>,
  nonRepeatingBatches: Map<string, BatchDraft>,
  grid: StructureGrid,
  catalog: SurfaceCatalog,
  blocks: AshfoxBlockSettings,
  tileTextureCache?: Map<string, TextureAsset>,
  atlasPrefix = 'struct_atlas',
  role: 'shell' | 'interior' = 'shell',
  profiles?: TrimProfileRegistry,
): {
  readonly batches: readonly StructureBakedBatch[];
  readonly textures: Readonly<Record<string, TextureAsset>>;
} => {
  if (fullBatches.size === 0 && nonRepeatingBatches.size === 0) {
    return { batches: [], textures: {} };
  }
  const promotedKeys = selectRepeatingBatchKeys(fullBatches, repeatingKeys);
  const sourceOf = (tile: string) => profiles?.tileSource(tile) ?? tile;
  const plan = collectPackingPlan(
    fullBatches,
    promotedKeys,
    (tile) => !!surfaceOf(catalog, baseTileId(sourceOf(tile))).value.border,
    // Translucent faces blend in an order, and a pane draws by a law of its own.
    (b) =>
      b.layer === 'translucent' ||
      (b.layer !== 'emissive' && isPaneTile(catalog, sourceOf(b.tileId))),
    nonRepeatingBatches,
  );
  const { atlasBatches, textures } = buildAtlasBatches(
    plan.atlasEntries,
    catalog,
    plan.repeatingReqs,
    blocks,
    tileTextureCache,
    atlasPrefix,
    profiles,
  );
  const originY = grid.originY ?? 0;
  const batches = [...atlasBatches, ...plan.repeatingBatches, ...plan.activeSpecial]
    .map((batch): StructureBakedBatch => {
      const pomBounds: number[] = [];
      if (textures[batch.textureId]?.pbr?.pomDepthM)
        appendQuadBounds(pomBounds, batch.uvs.subarray());
      return {
        pomBounds,
        ...(batch.repeats ? { repeats: batch.repeats } : {}),
        layer: batch.layer,
        ...(role === 'interior' ? { role } : {}),
        textureId: batch.textureId,
        ...finalizeMeshBatchBuffers(batch, originY),
      };
    })
    .sort((a, b) => compareText(a.layer, b.layer) || compareText(a.textureId, b.textureId));
  return { batches, textures };
};

interface DraftStore {
  readonly batches: Map<string, BatchDraft>;
}

interface MeshStores {
  readonly fullBatches: DraftStore;
  readonly intFullBatches: DraftStore;
  readonly ctx: { readonly batches: DraftStore };
  readonly intBatches: DraftStore;
  readonly repeatingKeys: Set<string>;
  readonly intRepeatingKeys: Set<string>;
}

export const packGreedyMesh = (
  catalog: SurfaceCatalog,
  g: MeshStores,
  grid: StructureGrid,
  blocks: AshfoxBlockSettings,
  tileTextureCache?: Map<string, TextureAsset>,
  profiles?: TrimProfileRegistry,
) => {
  const shell = packStructureBatches(
    g.fullBatches.batches,
    g.repeatingKeys,
    g.ctx.batches.batches,
    grid,
    catalog,
    blocks,
    tileTextureCache,
    'struct_atlas',
    'shell',
    profiles,
  );
  const interior = packStructureBatches(
    g.intFullBatches.batches,
    g.intRepeatingKeys,
    g.intBatches.batches,
    grid,
    catalog,
    blocks,
    tileTextureCache,
    'struct_interior_atlas',
    'interior',
  );
  return {
    batches: [...shell.batches, ...interior.batches],
    textures: { ...shell.textures, ...interior.textures },
  };
};
