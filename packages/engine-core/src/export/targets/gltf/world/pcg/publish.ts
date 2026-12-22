/**
 * Bounded-worker PCG regional artifact publisher: streams digest-addressed
 * immutable chunks, sidecars, archetypes, `interior_props` and HLOD tiles to
 * a credit-bounded sink, validates full #3484 HLOD closure via `validatePcgIndex`,
 * and atomically publishes the root macro index only after every check succeeds.
 */

import {
  encodePcgMacroIndex,
  encodePcgRegionPage,
  validatePcgIndex,
  type PcgChunkRecord,
  type PcgHlodRecord,
  type PcgMacroIndex,
  type PcgPageLocator,
  type PcgRegionPage,
} from '../../../../../../../library/sdk/spec/pcgIndex';
import {
  PCG_COORDINATE_SYSTEM,
  PCG_HLOD_SPANS_M,
  PCG_OWNERSHIP_RULE,
  PCG_SCHEMA_VERSION,
  pcgCellBounds,
  pcgCellKey,
  pcgCellToPage,
  pcgCompareCoord,
  pcgCompareTileAddr,
  pcgNormZero,
  pcgSha256Hex,
  type PcgArtifactRef,
  type PcgBounds3,
  type PcgCoord2,
  type PcgTileAddress,
} from '../../../../../../../library/sdk/spec/pcgTile';
import { evaluatePcgTile, type PcgRegionTile } from '../../../../../compiler/world/pcg/evaluate';
import { computePcgDirtyClosure } from '../../../../../compiler/world/pcg/invalidation';
import type { PcgRegionPlan } from '../../../../../compiler/world/pcg/plan';
import {
  bindPlacementsToArchetypes,
  compilePcgArchetypeRegistry,
  emitArchetypeBlobs,
  type PcgArchetypeRegistry,
  type PcgArchetypeSource,
} from './archetypes';
import {
  PCG_DEFAULT_CELLS_PER_PAGE,
  PCG_DEFAULT_MAX_IN_FLIGHT_BYTES,
  createCreditBoundedSink,
  digestAddressedPath,
  makeArtifactRef,
  type PcgArtifactSink,
} from './artifacts';
import { buildLeafLodChain, type PcgLandmarkInput, type PcgTileSummary } from './pyramid';
import {
  compareHlodSummaries,
  hlodSpanToIndexLevel,
  planHlodPrune,
  reduceHlodPyramid,
  regionTileToFieldSampler,
  summarizeRegionTile,
  unionBounds3,
  type PcgRegionSummary,
} from './reduce';
import { pcgChildCoords, pcgTileKey, type PcgTileCoord } from './seams';
import {
  encodePcgGiRayPair,
  encodePcgHeightSidecar,
  encodePcgNavSidecar,
  encodePcgSubSidecar,
  encodePcgTileMeshGlb,
  validatePcgArtifactSet,
} from './sidecars';
import type { PcgFieldSampler } from './weathering';

const HLOD_LEAF_SPAN_M = 64;
const DEFAULT_GRID_RES = 16;
const MACRO_ROOT_PATH = 'world_index.macro.json';

export interface PcgTileBakeTask {
  readonly plan: PcgRegionPlan;
  readonly coord: PcgCoord2;
  readonly gridRes: number;
  readonly includeGiRay: boolean;
  readonly archetypeRegistry: PcgArchetypeRegistry;
}

interface PcgTileBakeOutput {
  readonly coord: PcgCoord2;
  readonly chunkRecord: PcgChunkRecord;
  readonly regionSummary: PcgRegionSummary;
  readonly leafSummary: PcgTileSummary;
  readonly landmarks: readonly PcgLandmarkInput[];
  readonly maxArtifactBytes: number;
  readonly totalBytes: number;
  readonly peakScratchBytes: number;
  readonly blobs: readonly {
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly digest: string;
  }[];
  readonly sampler: PcgFieldSampler;
}

export type PcgTileBakeWorker = (
  task: PcgTileBakeTask,
) => Promise<PcgTileBakeOutput> | PcgTileBakeOutput;

export interface PcgPublishBakeInputs {
  readonly gridRes: number;
  readonly includeGiRay: boolean;
  readonly cellsPerPageAxis: number;
  readonly archetypeVariantHashes: ReadonlyMap<string, string>;
}

export interface PcgPublishedState {
  readonly macro: PcgMacroIndex;
  readonly macroDigest: string;
  readonly planDigest: string;
  readonly bakeInputs: PcgPublishBakeInputs;
  readonly chunkRecords: ReadonlyMap<string, PcgChunkRecord>;
  readonly regionSummaries: ReadonlyMap<string, PcgRegionSummary>;
  readonly leafSummaries: ReadonlyMap<string, PcgTileSummary>;
  readonly hlodSummaries: ReadonlyMap<string, PcgTileSummary>;
  readonly hlodRecords: ReadonlyMap<string, PcgHlodRecord>;
  readonly landmarksByCell: ReadonlyMap<string, readonly PcgLandmarkInput[]>;
  readonly pageLocators: ReadonlyMap<string, PcgPageLocator>;
  readonly pagesByPath: ReadonlyMap<string, Uint8Array>;
  readonly emittedArchetypes: ReadonlySet<string>;
}

export interface PcgPublishOptions {
  readonly plan: PcgRegionPlan;
  readonly coords: readonly PcgCoord2[];
  readonly archetypes?: readonly PcgArchetypeSource[];
  readonly cellsPerPageAxis?: number;
  readonly gridRes?: number;
  readonly maxWorkers?: number;
  readonly maxInFlightBytes?: number;
  readonly includeGiRay?: boolean;
  readonly signal?: AbortSignal;
  readonly sink: PcgArtifactSink;
  readonly worker?: PcgTileBakeWorker;
  readonly previous?: PcgPublishedState;
  readonly previousPlan?: PcgRegionPlan;
}

export interface PcgPublishStats {
  readonly workersUsed: number;
  readonly chunksTotal: number;
  readonly chunksBaked: number;
  readonly chunksReused: number;
  readonly hlodBuilt: number;
  readonly hlodReused: number;
  readonly pagesWritten: number;
  readonly pagesReused: number;
  readonly uniqueArchetypes: number;
  readonly uniqueInteriorProps: number;
  readonly maxChunkPayloadBytes: number;
  readonly maxArtifactBytes: number;
  readonly bytesWritten: number;
  readonly peakInFlightBytes: number;
  readonly peakResidentBytes: number;
  readonly peakBackpressureWaits: number;
  readonly durationMs: number;
}

export interface PcgPublishResult {
  readonly macro: PcgMacroIndex;
  readonly macroPath: string;
  readonly macroDigest: string;
  readonly macroBytes: Uint8Array;
  readonly archetypeRegistry: PcgArchetypeRegistry;
  readonly state: PcgPublishedState;
  readonly stats: PcgPublishStats;
}

const normalizeCoords = (coords: readonly PcgCoord2[]): readonly PcgCoord2[] => {
  const seen = new Map<string, PcgCoord2>();
  for (const [cx, cz] of coords) {
    const nx = pcgNormZero(cx);
    const nz = pcgNormZero(cz);
    seen.set(pcgCellKey(nx, nz), [nx, nz]);
  }
  return [...seen.values()].sort(pcgCompareCoord);
};

const tileBounds64 = (tile: PcgRegionTile, cx: number, cz: number): PcgBounds3 => {
  const xz = pcgCellBounds(cx, cz, HLOD_LEAF_SPAN_M);
  const minY = pcgNormZero(tile.boundsMin[1]);
  const maxY = pcgNormZero(Math.max(minY, tile.boundsMax[1]));
  return { min: [xz.minX, minY, xz.minZ], max: [xz.maxX, maxY, xz.maxZ] };
};

const bakeOneTile = (task: PcgTileBakeTask): PcgTileBakeOutput => {
  const [cx, cz] = task.coord;
  const tile = evaluatePcgTile(task.plan, { tx: cx, tz: cz });
  const bounds = tileBounds64(tile, cx, cz);
  const bound = bindPlacementsToArchetypes(
    tile.placements,
    tile.candidates,
    tile.skirts,
    task.archetypeRegistry,
    HLOD_LEAF_SPAN_M,
  );
  const sampler = regionTileToFieldSampler(tile);
  const leafCoord: PcgTileCoord = { level: HLOD_LEAF_SPAN_M, tx: cx, tz: cz };
  const [lod0] = buildLeafLodChain(leafCoord, sampler, {
    gridRes: task.gridRes,
    seaLevel: task.plan.tileConfig.seaLevel,
    landmarks: bound.landmarks,
  });
  const meshBytes = encodePcgTileMeshGlb(`c_${cx}_${cz}`, lod0.mesh, 0, lod0.hash);
  const heightEnc = encodePcgHeightSidecar(
    tile.parcelField.heights,
    tile.tileVerts,
    tile.tileSize / Math.max(1, tile.tileVerts - 1),
    Math.floor(bounds.min[1]),
    Math.ceil(bounds.max[1]),
  );
  const navEnc = encodePcgNavSidecar(tile.occupancyField.flags, tile.tileVerts);
  const subBytes = encodePcgSubSidecar(tile);
  const artifacts: PcgArtifactRef[] = [];
  const blobs: { path: string; bytes: Uint8Array; digest: string }[] = [];
  const push = (kind: PcgArtifactRef['kind'], bytes: Uint8Array, ext: string): void => {
    const tmpDigest = pcgSha256Hex(bytes);
    const path = digestAddressedPath(`chunks/${kind}`, tmpDigest, ext);
    const { ref, digest } = makeArtifactRef(kind, path, 'raw', bytes, bounds);
    artifacts.push(ref);
    blobs.push({ path, bytes, digest });
  };
  push('mesh', meshBytes, 'glb');
  push('height', heightEnc.bytes, 'height.bin');
  push('nav', navEnc.bytes, 'nav.bin');
  if (subBytes) push('sub', subBytes, 'sub.bin');
  if (task.includeGiRay) {
    const { giBytes, rayBytes } = encodePcgGiRayPair(tile);
    push('gi', giBytes, 'gi.bin');
    push('ray', rayBytes, 'ray.bin');
  }
  artifacts.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  validatePcgArtifactSet(new Set(artifacts.map((a) => a.kind)), true, pcgCellKey(cx, cz));
  let maxArtifactBytes = 0;
  let totalBytes = 0;
  for (const b of blobs) {
    totalBytes += b.bytes.byteLength;
    if (b.bytes.byteLength > maxArtifactBytes) maxArtifactBytes = b.bytes.byteLength;
  }
  const { mesh: _m, waterMesh: _w, ...leafSummary } = lod0;
  return {
    coord: [cx, cz],
    chunkRecord: {
      cx,
      cz,
      boundsMin: bounds.min,
      boundsMax: bounds.max,
      artifacts,
      placements: bound.placements,
      placementRefs: tile.placementRefs,
    },
    regionSummary: summarizeRegionTile(tile, lod0.landmarkProxies),
    leafSummary,
    landmarks: bound.landmarks,
    maxArtifactBytes,
    totalBytes,
    peakScratchBytes: tile.stats.scratchBytes + lod0.scratchBytes,
    blobs,
    sampler,
  };
};

const runBoundedWorkers = async (
  tasks: readonly PcgTileBakeTask[],
  maxWorkers: number,
  runner: PcgTileBakeWorker,
  signal: AbortSignal | undefined,
  onResult: (out: PcgTileBakeOutput) => Promise<void>,
): Promise<number> => {
  if (tasks.length === 0) return 0;
  const workerCount = Math.max(1, Math.min(Math.trunc(maxWorkers), tasks.length));
  let cursor = 0;
  const runLoop = async (): Promise<void> => {
    while (cursor < tasks.length) {
      if (signal?.aborted) throw new Error('PCG publish cancelled');
      const idx = cursor;
      cursor += 1;
      const out = await runner(tasks[idx]!);
      await onResult(out);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runLoop()));
  return workerCount;
};

const buildArchetypeVariantHashes = (
  registry: PcgArchetypeRegistry,
): ReadonlyMap<string, string> => {
  const out = new Map<string, string>();
  for (const key of [...registry.byVariantKey.keys()].sort()) {
    out.set(key, registry.byVariantKey.get(key)!.archetypeHash);
  }
  return out;
};

const markArchetypeDirtyCells = (
  dirty: Set<string>,
  coords: readonly PcgCoord2[],
  prev: PcgPublishedState,
  nextVariantHashes: ReadonlyMap<string, string>,
  archetypeRegistry: PcgArchetypeRegistry,
): void => {
  const prevVariants = prev.bakeInputs.archetypeVariantHashes;
  let variantAdded = false;
  for (const key of nextVariantHashes.keys()) {
    if (!prevVariants.has(key)) {
      variantAdded = true;
      break;
    }
  }
  const changedOldHashes = new Set<string>();
  for (const [key, oldHash] of prevVariants) {
    if (nextVariantHashes.get(key) !== oldHash) changedOldHashes.add(oldHash);
  }
  if (!variantAdded && changedOldHashes.size === 0) return;
  for (const [cx, cz] of coords) {
    const key = pcgCellKey(cx, cz);
    if (dirty.has(key)) continue;
    const prevChunk = prev.chunkRecords.get(key);
    if (!prevChunk || prevChunk.placements.length === 0) continue;
    if (
      variantAdded ||
      prevChunk.placements.some(
        (p) =>
          changedOldHashes.has(p.archetypeHash) || !archetypeRegistry.byHash.has(p.archetypeHash),
      )
    ) {
      dirty.add(key);
    }
  }
};

const resolveDirtyKeys = (
  opts: PcgPublishOptions,
  coords: readonly PcgCoord2[],
  bakeInputs: PcgPublishBakeInputs,
  archetypeRegistry: PcgArchetypeRegistry,
): ReadonlySet<string> | null => {
  const prev = opts.previous;
  if (!prev || !opts.previousPlan) return null;
  if (prev.planDigest !== opts.previousPlan.digest) return null;
  if (prev.bakeInputs.gridRes !== bakeInputs.gridRes) return null;
  if (prev.bakeInputs.includeGiRay !== bakeInputs.includeGiRay) return null;
  const fieldCoords = coords.map(([tx, tz]) => ({ tx, tz }));
  const closure = computePcgDirtyClosure(opts.previousPlan, opts.plan, fieldCoords);
  const dirty = new Set(closure.dirtyKeys);
  markArchetypeDirtyCells(
    dirty,
    coords,
    prev,
    bakeInputs.archetypeVariantHashes,
    archetypeRegistry,
  );
  return dirty;
};

const toHlodRecord = (
  level: 3 | 4 | 5,
  tx: number,
  tz: number,
  spanM: 256 | 1024 | 4096,
  metricErrorM: number,
  bounds: PcgBounds3,
  children: readonly PcgTileAddress[],
  artifact: PcgArtifactRef,
): PcgHlodRecord => ({
  level,
  tx,
  tz,
  spanM,
  maxErrorM: pcgNormZero(metricErrorM),
  boundsMin: bounds.min,
  boundsMax: bounds.max,
  children: [...children].sort(pcgCompareTileAddr),
  artifacts: [artifact],
});

const collectPresentChildren = (
  coord: PcgTileCoord,
  chunkKeys: ReadonlySet<string>,
  hlodKeys: ReadonlySet<string>,
): readonly PcgTileAddress[] => {
  const out: PcgTileAddress[] = [];
  for (const child of pcgChildCoords(coord)) {
    const idxLevel = hlodSpanToIndexLevel(child.level);
    const present =
      idxLevel === 0
        ? chunkKeys.has(pcgCellKey(child.tx, child.tz))
        : hlodKeys.has(`${idxLevel}:${child.tx},${child.tz}`);
    if (present) out.push({ level: idxLevel, tx: child.tx, tz: child.tz });
  }
  return out.sort(pcgCompareTileAddr);
};

const resolveHlodPageOwner = (
  h: PcgHlodRecord,
  cellsPerPageAxis: number,
  pageSpanM: number,
  chunkBuckets: ReadonlyMap<string, PcgChunkRecord[]>,
): PcgCoord2 => {
  const scale = h.spanM / HLOD_LEAF_SPAN_M;
  const baseOwner = pcgCellToPage(h.tx * scale, h.tz * scale, cellsPerPageAxis);
  if (h.spanM <= pageSpanM || chunkBuckets.has(pcgCellKey(baseOwner[0], baseOwner[1]))) {
    return baseOwner;
  }
  if (h.children.length > 0) {
    const first = h.children[0]!;
    const cScale = first.level === 0 ? 1 : first.level === 3 ? 4 : first.level === 4 ? 16 : 64;
    const childOwner = pcgCellToPage(first.tx * cScale, first.tz * cScale, cellsPerPageAxis);
    if (chunkBuckets.has(pcgCellKey(childOwner[0], childOwner[1]))) return childOwner;
  }
  const minCx = h.tx * scale;
  const minCz = h.tz * scale;
  const hit = [...chunkBuckets.keys()].sort().find((k) => {
    const [bx, bz] = k.split(',').map(Number);
    return (
      (bx! + 1) * cellsPerPageAxis > minCx &&
      bx! * cellsPerPageAxis < minCx + scale &&
      (bz! + 1) * cellsPerPageAxis > minCz &&
      bz! * cellsPerPageAxis < minCz + scale
    );
  });
  if (!hit) return baseOwner;
  const [hx, hz] = hit.split(',').map(Number);
  return [hx!, hz!];
};

const buildSinglePage = (
  worldId: string,
  px: number,
  pz: number,
  cellsPerPageAxis: number,
  pageSpanM: number,
  chunks: PcgChunkRecord[],
  hlod: PcgHlodRecord[],
): {
  readonly page: PcgRegionPage;
  readonly locator: PcgPageLocator;
  readonly bytes: Uint8Array;
} => {
  const pXz = pcgCellBounds(px, pz, pageSpanM);
  const memberBoxes: PcgBounds3[] = [
    ...chunks.map((c) => ({ min: c.boundsMin, max: c.boundsMax })),
    ...hlod
      .filter((h) => h.spanM <= pageSpanM)
      .map((h) => ({ min: h.boundsMin, max: h.boundsMax })),
  ];
  const union = unionBounds3(
    memberBoxes.length > 0
      ? memberBoxes
      : hlod.map((h) => ({ min: h.boundsMin, max: h.boundsMax })),
  );
  const boundsMin: PcgBounds3['min'] = [pXz.minX, union.min[1], pXz.minZ];
  const boundsMax: PcgBounds3['max'] = [pXz.maxX, Math.max(union.min[1], union.max[1]), pXz.maxZ];
  const page: PcgRegionPage = {
    schemaVersion: PCG_SCHEMA_VERSION,
    worldId,
    px,
    pz,
    baseTileSizeM: HLOD_LEAF_SPAN_M,
    cellsPerPageAxis,
    boundsMin,
    boundsMax,
    chunks,
    hlod,
  };
  const enc = encodePcgRegionPage(page);
  const path = digestAddressedPath(`pages/p_${px}_${pz}`, enc.digest, 'page.json');
  return {
    page,
    bytes: enc.bytes,
    locator: { px, pz, path, digest: enc.digest, byteLength: enc.byteLength, boundsMin, boundsMax },
  };
};

const assemblePages = (
  worldId: string,
  cellsPerPageAxis: number,
  chunkRecords: ReadonlyMap<string, PcgChunkRecord>,
  hlodRecords: ReadonlyMap<string, PcgHlodRecord>,
  prevLocators: ReadonlyMap<string, PcgPageLocator>,
  prevPagesByPath: ReadonlyMap<string, Uint8Array>,
): {
  readonly pages: readonly PcgRegionPage[];
  readonly locators: readonly PcgPageLocator[];
  readonly pageLocatorsMap: Map<string, PcgPageLocator>;
  readonly pagesByPath: Map<string, Uint8Array>;
  readonly toWrite: readonly { readonly locator: PcgPageLocator; readonly bytes: Uint8Array }[];
  readonly pagesReused: number;
} => {
  const chunkBuckets = new Map<string, PcgChunkRecord[]>();
  const hlodBuckets = new Map<string, PcgHlodRecord[]>();
  const pageCoords = new Map<string, PcgCoord2>();
  const ensureBucket = (px: number, pz: number): string => {
    const key = pcgCellKey(px, pz);
    if (!pageCoords.has(key)) pageCoords.set(key, [pcgNormZero(px), pcgNormZero(pz)]);
    return key;
  };
  for (const ch of chunkRecords.values()) {
    const [px, pz] = pcgCellToPage(ch.cx, ch.cz, cellsPerPageAxis);
    const key = ensureBucket(px, pz);
    const list = chunkBuckets.get(key);
    if (list) list.push(ch);
    else chunkBuckets.set(key, [ch]);
  }
  const pageSpanM = HLOD_LEAF_SPAN_M * cellsPerPageAxis;
  for (const h of hlodRecords.values()) {
    const [px, pz] = resolveHlodPageOwner(h, cellsPerPageAxis, pageSpanM, chunkBuckets);
    const key = ensureBucket(px, pz);
    const list = hlodBuckets.get(key);
    if (list) list.push(h);
    else hlodBuckets.set(key, [h]);
  }
  const orderedKeys = [...pageCoords.entries()].sort((a, b) => pcgCompareCoord(a[1], b[1]));
  const pages: PcgRegionPage[] = [];
  const locators: PcgPageLocator[] = [];
  const pageLocatorsMap = new Map<string, PcgPageLocator>();
  const pagesByPath = new Map<string, Uint8Array>();
  const toWrite: { locator: PcgPageLocator; bytes: Uint8Array }[] = [];
  let pagesReused = 0;
  for (const [key, [px, pz]] of orderedKeys) {
    const chunks = (chunkBuckets.get(key) ?? []).sort((a, b) =>
      pcgCompareCoord([a.cx, a.cz], [b.cx, b.cz]),
    );
    const hlod = (hlodBuckets.get(key) ?? []).sort(pcgCompareTileAddr);
    const { page, locator, bytes } = buildSinglePage(
      worldId,
      px,
      pz,
      cellsPerPageAxis,
      pageSpanM,
      chunks,
      hlod,
    );
    const prev = prevLocators.get(key);
    const reuse =
      prev !== undefined && prev.digest === locator.digest && prevPagesByPath.has(prev.path);
    const active = reuse ? prev : locator;
    if (reuse) {
      pagesReused += 1;
      pagesByPath.set(prev.path, prevPagesByPath.get(prev.path)!);
    } else {
      toWrite.push({ locator, bytes });
      pagesByPath.set(locator.path, bytes);
    }
    locators.push(active);
    pageLocatorsMap.set(key, active);
    pages.push(page);
  }
  return { pages, locators, pageLocatorsMap, pagesByPath, toWrite, pagesReused };
};

const sameTileChildren = (a: readonly PcgTileAddress[], b: readonly PcgTileAddress[]): boolean =>
  a.length === b.length &&
  a.every((c, i) => c.level === b[i]!.level && c.tx === b[i]!.tx && c.tz === b[i]!.tz);

const emitHlodAncestors = async (
  changedTiles: ReturnType<typeof reduceHlodPyramid>['changedTiles'],
  reusedKeys: readonly string[],
  presentChunkKeys: ReadonlySet<string>,
  presentHlodKeys: ReadonlySet<string>,
  prev: PcgPublishedState | undefined,
  sink: PcgArtifactSink,
  signal: AbortSignal | undefined,
): Promise<{
  readonly hlodRecords: Map<string, PcgHlodRecord>;
  readonly hlodBuilt: number;
  readonly hlodReused: number;
  readonly maxArtifactBytes: number;
}> => {
  const hlodRecords = new Map<string, PcgHlodRecord>();
  let hlodBuilt = 0;
  let hlodReused = 0;
  let maxArtifactBytes = 0;
  for (const tile of changedTiles) {
    if (tile.coord.level === HLOD_LEAF_SPAN_M) continue;
    const idxLevel = hlodSpanToIndexLevel(tile.coord.level) as 3 | 4 | 5;
    const cKey = `${idxLevel}:${tile.coord.tx},${tile.coord.tz}`;
    const children = collectPresentChildren(tile.coord, presentChunkKeys, presentHlodKeys);
    const prevRec = prev?.hlodRecords.get(cKey);
    if (
      prevRec &&
      sameTileChildren(prevRec.children, children) &&
      compareHlodSummaries(prev?.hlodSummaries.get(tile.key), tile)
    ) {
      hlodRecords.set(cKey, prevRec);
      hlodReused += 1;
      continue;
    }
    const glb = encodePcgTileMeshGlb(
      `hlod_l${idxLevel}_${tile.coord.tx}_${tile.coord.tz}`,
      tile.mesh,
      idxLevel,
      tile.hash,
    );
    const bounds: PcgBounds3 = { min: tile.boundsMin, max: tile.boundsMax };
    const path = digestAddressedPath(`tiles/l${idxLevel}`, pcgSha256Hex(glb), 'glb');
    const { ref, digest } = makeArtifactRef('mesh', path, 'raw', glb, bounds);
    validatePcgArtifactSet(new Set([ref.kind]), false, cKey);
    await sink.write(path, glb, digest, signal);
    if (glb.byteLength > maxArtifactBytes) maxArtifactBytes = glb.byteLength;
    hlodRecords.set(
      cKey,
      toHlodRecord(
        idxLevel,
        tile.coord.tx,
        tile.coord.tz,
        tile.coord.level,
        tile.metricErrorM,
        bounds,
        children,
        ref,
      ),
    );
    hlodBuilt += 1;
  }
  for (const key of reusedKeys) {
    const [lv, tx, tz] = key.split(':').map(Number);
    if (lv === HLOD_LEAF_SPAN_M) continue;
    const idxLevel = hlodSpanToIndexLevel(lv as 256 | 1024 | 4096) as 3 | 4 | 5;
    const cKey = `${idxLevel}:${tx},${tz}`;
    const prevRec = prev?.hlodRecords.get(cKey);
    if (prevRec) {
      hlodRecords.set(cKey, prevRec);
      hlodReused += 1;
    }
  }
  return { hlodRecords, hlodBuilt, hlodReused, maxArtifactBytes };
};

const partitionChunkWork = (
  coords: readonly PcgCoord2[],
  options: PcgPublishOptions,
  dirtyKeys: ReadonlySet<string> | null,
  gridRes: number,
  includeGiRay: boolean,
  archetypeRegistry: PcgArchetypeRegistry,
) => {
  const prev = options.previous;
  const chunkRecords = new Map<string, PcgChunkRecord>();
  const regionSummaries = new Map<string, PcgRegionSummary>();
  const leafSummaries = new Map<string, PcgTileSummary>();
  const landmarksByCell = new Map<string, readonly PcgLandmarkInput[]>();
  const tasks: PcgTileBakeTask[] = [];
  let chunksReused = 0;
  for (const [cx, cz] of coords) {
    const key = pcgCellKey(cx, cz);
    const prevChunk = prev?.chunkRecords.get(key);
    if (prevChunk !== undefined && dirtyKeys !== null && !dirtyKeys.has(key) && prev) {
      chunkRecords.set(key, prevChunk);
      const rs = prev.regionSummaries.get(key);
      const ls = prev.leafSummaries.get(key);
      const lms = prev.landmarksByCell.get(key);
      if (rs) regionSummaries.set(key, rs);
      if (ls) leafSummaries.set(key, ls);
      if (lms) landmarksByCell.set(key, lms);
      chunksReused += 1;
    } else {
      tasks.push({
        plan: options.plan,
        coord: [cx, cz],
        gridRes,
        includeGiRay,
        archetypeRegistry,
      });
    }
  }
  return { chunkRecords, regionSummaries, leafSummaries, landmarksByCell, tasks, chunksReused };
};

const collectPresentHlodKeys = (summaries: ReadonlyMap<string, PcgTileSummary>): Set<string> => {
  const out = new Set<string>();
  for (const key of summaries.keys()) {
    const [lv, tx, tz] = key.split(':').map(Number);
    if (lv === HLOD_LEAF_SPAN_M) continue;
    out.add(`${hlodSpanToIndexLevel(lv as 256 | 1024 | 4096)}:${tx},${tz}`);
  }
  return out;
};

const populatePruneSeedSamplers = async (
  seedLeaves: readonly PcgTileCoord[],
  options: PcgPublishOptions,
  gridRes: number,
  includeGiRay: boolean,
  archetypeRegistry: PcgArchetypeRegistry,
  samplerByLeafKey: Map<string, PcgFieldSampler>,
): Promise<void> => {
  for (const seedLeaf of seedLeaves) {
    const lk = pcgTileKey(seedLeaf);
    if (samplerByLeafKey.has(lk)) continue;
    if (options.worker) {
      const out = await options.worker({
        plan: options.plan,
        coord: [seedLeaf.tx, seedLeaf.tz],
        gridRes,
        includeGiRay,
        archetypeRegistry,
      });
      samplerByLeafKey.set(lk, out.sampler);
    } else {
      const tile = evaluatePcgTile(options.plan, { tx: seedLeaf.tx, tz: seedLeaf.tz });
      samplerByLeafKey.set(lk, regionTileToFieldSampler(tile));
    }
  }
};

/**
 * Publishes regional PCG chunks, sidecars, deduplicated archetypes, `interior_props`
 * and incremental HLOD tiles with bounded worker concurrency and credit-bounded sink
 * streaming. Validates full #3484 closure before atomically committing the root index.
 */
export const publishPcgRegion = async (options: PcgPublishOptions): Promise<PcgPublishResult> => {
  const startMs = Date.now();
  const cellsPerPageAxis = options.cellsPerPageAxis ?? PCG_DEFAULT_CELLS_PER_PAGE;
  const gridRes = options.gridRes ?? DEFAULT_GRID_RES;
  const includeGiRay = options.includeGiRay ?? true;
  const maxWorkers = Math.max(1, Math.trunc(options.maxWorkers ?? 1));
  const boundedSink = createCreditBoundedSink(
    options.sink,
    options.maxInFlightBytes ?? PCG_DEFAULT_MAX_IN_FLIGHT_BYTES,
    options.signal,
  );
  const coords = normalizeCoords(options.coords);
  const archetypeRegistry = compilePcgArchetypeRegistry(options.archetypes ?? []);
  const bakeInputs: PcgPublishBakeInputs = {
    gridRes,
    includeGiRay,
    cellsPerPageAxis,
    archetypeVariantHashes: buildArchetypeVariantHashes(archetypeRegistry),
  };
  const prev = options.previous;
  const dirtyKeys = resolveDirtyKeys(options, coords, bakeInputs, archetypeRegistry);
  const work = partitionChunkWork(
    coords,
    options,
    dirtyKeys,
    gridRes,
    includeGiRay,
    archetypeRegistry,
  );
  const canReuseHlod =
    prev !== undefined &&
    options.previousPlan !== undefined &&
    prev.planDigest === options.previousPlan.digest &&
    prev.bakeInputs.gridRes === gridRes;
  const samplerByLeafKey = new Map<string, PcgFieldSampler>();
  let [maxChunkPayloadBytes, maxArtifactBytes, peakResidentBytes] = [0, 0, 0];

  try {
    const { emittedHashes } = await emitArchetypeBlobs(
      archetypeRegistry,
      prev?.emittedArchetypes ?? new Set(),
      boundedSink,
      options.signal,
    );
    const workersUsed = await runBoundedWorkers(
      work.tasks,
      maxWorkers,
      options.worker ?? bakeOneTile,
      options.signal,
      async (out) => {
        const key = pcgCellKey(out.coord[0], out.coord[1]);
        for (const blob of out.blobs) {
          await boundedSink.write(blob.path, blob.bytes, blob.digest, options.signal);
        }
        work.chunkRecords.set(key, out.chunkRecord);
        work.regionSummaries.set(key, out.regionSummary);
        work.leafSummaries.set(key, out.leafSummary);
        work.landmarksByCell.set(key, out.landmarks);
        samplerByLeafKey.set(
          pcgTileKey({ level: HLOD_LEAF_SPAN_M, tx: out.coord[0], tz: out.coord[1] }),
          out.sampler,
        );
        maxChunkPayloadBytes = Math.max(maxChunkPayloadBytes, out.totalBytes);
        maxArtifactBytes = Math.max(maxArtifactBytes, out.maxArtifactBytes);
        peakResidentBytes = Math.max(peakResidentBytes, out.peakScratchBytes);
      },
    );
    const allLeafCoords: readonly PcgTileCoord[] = coords.map(([tx, tz]) => ({
      level: HLOD_LEAF_SPAN_M,
      tx,
      tz,
    }));
    const rebuiltLeafCoords: readonly PcgTileCoord[] = work.tasks.map((t) => ({
      level: HLOD_LEAF_SPAN_M,
      tx: t.coord[0],
      tz: t.coord[1],
    }));
    const pruned = canReuseHlod
      ? planHlodPrune(prev.hlodSummaries, allLeafCoords, rebuiltLeafCoords)
      : { prunedSummaries: new Map<string, PcgTileSummary>(), seedLeaves: [] };
    if (canReuseHlod && rebuiltLeafCoords.length < allLeafCoords.length) {
      await populatePruneSeedSamplers(
        pruned.seedLeaves,
        options,
        gridRes,
        includeGiRay,
        archetypeRegistry,
        samplerByLeafKey,
      );
    }
    const hlodReduced = reduceHlodPyramid(
      pruned.prunedSummaries,
      allLeafCoords,
      [...rebuiltLeafCoords, ...pruned.seedLeaves],
      samplerByLeafKey,
      [...work.landmarksByCell.values()].flat(),
      { gridRes, seaLevel: options.plan.tileConfig.seaLevel },
    );
    const hlodOut = await emitHlodAncestors(
      hlodReduced.changedTiles,
      hlodReduced.reusedKeys,
      new Set(work.chunkRecords.keys()),
      collectPresentHlodKeys(hlodReduced.summaries),
      canReuseHlod ? prev : undefined,
      boundedSink,
      options.signal,
    );
    maxArtifactBytes = Math.max(maxArtifactBytes, hlodOut.maxArtifactBytes);
    const assembled = assemblePages(
      options.plan.worldId,
      cellsPerPageAxis,
      work.chunkRecords,
      hlodOut.hlodRecords,
      prev?.pageLocators ?? new Map(),
      prev?.pagesByPath ?? new Map(),
    );
    for (const { locator, bytes } of assembled.toWrite) {
      await boundedSink.write(locator.path, bytes, locator.digest, options.signal);
      maxArtifactBytes = Math.max(maxArtifactBytes, bytes.byteLength);
    }
    const macro: PcgMacroIndex = {
      schemaVersion: PCG_SCHEMA_VERSION,
      worldId: options.plan.worldId,
      coordinateSystem: PCG_COORDINATE_SYSTEM,
      ownership: PCG_OWNERSHIP_RULE,
      baseTileSizeM: HLOD_LEAF_SPAN_M,
      hlodSpansM: PCG_HLOD_SPANS_M,
      cellsPerPageAxis,
      worldBounds: unionBounds3(
        assembled.locators.map((l) => ({ min: l.boundsMin, max: l.boundsMax })),
      ),
      pages: assembled.locators,
    };
    validatePcgIndex(macro, assembled.pagesByPath);
    const macroBytes = encodePcgMacroIndex(macro);
    const macroDigest = pcgSha256Hex(macroBytes);
    await boundedSink.commitRoot(MACRO_ROOT_PATH, macroBytes, macroDigest, options.signal);
    const sinkStats = boundedSink.stats();
    return {
      macro,
      macroPath: MACRO_ROOT_PATH,
      macroDigest,
      macroBytes,
      archetypeRegistry,
      state: {
        macro,
        macroDigest,
        planDigest: options.plan.digest,
        bakeInputs,
        chunkRecords: work.chunkRecords,
        regionSummaries: work.regionSummaries,
        leafSummaries: work.leafSummaries,
        hlodSummaries: hlodReduced.summaries,
        hlodRecords: hlodOut.hlodRecords,
        landmarksByCell: work.landmarksByCell,
        pageLocators: assembled.pageLocatorsMap,
        pagesByPath: assembled.pagesByPath,
        emittedArchetypes: emittedHashes,
      },
      stats: {
        workersUsed,
        chunksTotal: coords.length,
        chunksBaked: work.tasks.length,
        chunksReused: work.chunksReused,
        hlodBuilt: hlodOut.hlodBuilt,
        hlodReused: hlodOut.hlodReused,
        pagesWritten: assembled.toWrite.length,
        pagesReused: assembled.pagesReused,
        uniqueArchetypes: archetypeRegistry.uniqueExteriorCount,
        uniqueInteriorProps: archetypeRegistry.uniqueInteriorPropCount,
        maxChunkPayloadBytes,
        maxArtifactBytes,
        bytesWritten: sinkStats.bytesWritten,
        peakInFlightBytes: sinkStats.peakInFlightBytes,
        peakResidentBytes: Math.max(peakResidentBytes, hlodReduced.peakScratchBytes),
        peakBackpressureWaits: sinkStats.peakBackpressureWaits,
        durationMs: Date.now() - startMs,
      },
    };
  } catch (err) {
    await boundedSink.abort?.(err);
    throw err;
  }
};
