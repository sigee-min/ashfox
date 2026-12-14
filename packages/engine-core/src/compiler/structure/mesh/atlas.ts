import { compareText } from '@ashfox/internal-contracts';
import type { TextureAsset } from '../../../model/texture';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';
import type { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';
import type { TrimProfileRegistry } from '../trim/trimProfile';
import type { BlockRenderLayer } from '../tiles/blocks';
import type { AtlasRepeat, StructureBakedBatch, StructureGrid } from '../contract';
import {
  appendDemotedFullBatch,
  appendPackedBatch,
  countMultiQuadSavings,
  createMeshBatchBuffers,
  finalizeMeshBatchBuffers,
  readableMeshBatch,
} from './atlasDemote';
import { appendQuadBounds } from './faceBounds';
import {
  type AtlasBatchLayer,
  tileLayerKey,
  type AtlasSubRect,
  buildPackedStructureAtlases,
  buildStructureTileTextures,
} from './atlasLayers';

interface AtlasBatchDraft {
  repeats?: AtlasRepeat[];
  readonly layer: AtlasBatchLayer;
  readonly tileId: string;
  readonly textureId: string;
  readonly positions: GrowableFloat64;
  readonly normals: GrowableFloat64;
  readonly uvs: GrowableFloat64;
  readonly colors: GrowableFloat64;
  readonly indices: GrowableUint32;
}

const MAX_REPEATING_BATCHES = 9;
const MIN_REPEATING_QUAD_SAVINGS = 12;

const makeDraft = (
  layer: AtlasBatchLayer,
  tileId: string,
  textureId = tileId,
): AtlasBatchDraft => ({
  layer,
  tileId,
  textureId,
  ...createMeshBatchBuffers(),
});

const selectRepeatingBatchKeys = (
  fullBatches: Map<string, AtlasBatchDraft>,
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
  nonRepeating?: AtlasBatchDraft;
  repeat?: AtlasBatchDraft;
  readonly demoted: AtlasBatchDraft[];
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
  b: AtlasBatchDraft,
  specialByKey: Map<string, AtlasBatchDraft>,
  atlasByTile: Map<string, AtlasTileEntry>,
): void => {
  if (b.layer !== 'translucent') {
    tileEntry(atlasByTile, b.layer, b.tileId).demoted.push(b);
    return;
  }
  const spKey = `${b.layer}:${b.textureId}`;
  const dst = specialByKey.get(spKey) ?? makeDraft(b.layer, b.tileId, b.textureId);
  specialByKey.set(spKey, dst);
  appendDemotedFullBatch(dst, readableMeshBatch(b));
};

function collectNonRepeating(
  nonRepeatingBatches: Map<string, AtlasBatchDraft>,
  specialByKey: Map<string, AtlasBatchDraft>,
  atlasByTile: Map<string, AtlasTileEntry>,
) {
  for (const b of nonRepeatingBatches.values()) {
    if (b.indices.length === 0) continue;
    if (b.layer === 'translucent') specialByKey.set(`${b.layer}:${b.textureId}`, b);
    else tileEntry(atlasByTile, b.layer, b.tileId).nonRepeating = b;
  }
}

const collectPackingPlan = (
  fullBatches: Map<string, AtlasBatchDraft>,
  promotedKeys: ReadonlySet<string>,
  bordered: (tile: string) => boolean,
  nonRepeatingBatches: Map<string, AtlasBatchDraft>,
) => {
  const repeatingBatches: AtlasBatchDraft[] = [];
  const repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[] = [];
  const specialByKey = new Map<string, AtlasBatchDraft>();
  const atlasByTile = new Map<string, AtlasTileEntry>();
  collectNonRepeating(nonRepeatingBatches, specialByKey, atlasByTile);
  for (const [key, b] of fullBatches) {
    if (b.indices.length === 0) continue;
    if (!promotedKeys.has(key)) {
      routeDemotedBatch(b, specialByKey, atlasByTile);
      continue;
    }
    if (b.layer !== 'translucent' && bordered(b.tileId)) {
      tileEntry(atlasByTile, b.layer, b.tileId).repeat = b;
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

function appendAtlasEntry(dst: AtlasBatchDraft, entry: AtlasTileEntry, rect: AtlasSubRect) {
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
  repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[],
  tileTextureCache?: Map<string, TextureAsset>,
  atlasPrefix = 'struct_atlas',
  profiles?: TrimProfileRegistry,
) => {
  const source = (entry: AtlasTileEntry) => profiles?.tileSource(entry.tileId) ?? entry.tileId;
  const atlas = buildPackedStructureAtlases(
    atlasEntries.map((entry) => ({ layer: entry.layer, tileId: source(entry) })),
    catalog,
    atlasPrefix,
  );
  const atlasByLayer = new Map<BlockRenderLayer, AtlasBatchDraft>();
  for (const entry of atlasEntries) {
    const rect = atlas.rects.get(tileLayerKey(entry.layer, source(entry)))!;
    const dst = atlasByLayer.get(entry.layer) ?? makeDraft(entry.layer, rect.textureId);
    atlasByLayer.set(entry.layer, dst);
    appendAtlasEntry(dst, entry, rect);
  }
  const tileTextures = buildStructureTileTextures(repeatingReqs, catalog, tileTextureCache);
  return {
    atlasBatches: [...atlasByLayer.values()],
    textures: { ...atlas.textures, ...tileTextures },
  };
};

/** Packs non-repeating batches into layer atlases while preserving top repeating tile batches. */
export const packStructureBatches = (
  fullBatches: Map<string, AtlasBatchDraft>,
  repeatingKeys: Set<string>,
  nonRepeatingBatches: Map<string, AtlasBatchDraft>,
  grid: StructureGrid,
  catalog: SurfaceCatalog,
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
  const plan = collectPackingPlan(
    fullBatches,
    promotedKeys,
    (tile) => !!surfaceOf(catalog, profiles?.tileSource(tile) ?? tile).value.border,
    nonRepeatingBatches,
  );
  const { atlasBatches, textures } = buildAtlasBatches(
    plan.atlasEntries,
    catalog,
    plan.repeatingReqs,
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
  readonly batches: Map<string, AtlasBatchDraft>;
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
  tileTextureCache?: Map<string, TextureAsset>,
  profiles?: TrimProfileRegistry,
) => {
  const shell = packStructureBatches(
    g.fullBatches.batches,
    g.repeatingKeys,
    g.ctx.batches.batches,
    grid,
    catalog,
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
    tileTextureCache,
    'struct_interior_atlas',
    'interior',
  );
  return {
    batches: [...shell.batches, ...interior.batches],
    textures: { ...shell.textures, ...interior.textures },
  };
};
