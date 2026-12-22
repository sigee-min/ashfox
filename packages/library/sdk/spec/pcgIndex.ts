/**
 * Sparse PCG macro index, bounded region page schema, O(log P) single-tile reader
 * and portable conformance vectors shared by Three.js and Bevy (Layer 1 spec SSOT).
 */

import { wireRequired, type WireTable } from './wire.ts';
import {
  PCG_COORDINATE_SYSTEM,
  PCG_HLOD_SPANS_M,
  PCG_OWNERSHIP_RULE,
  PCG_SCHEMA_VERSION,
  PCG_TILE_ADDR_WIRE,
  assertPcgDigest,
  assertPcgI32,
  assertPcgSafePath,
  assertPcgU32,
  checkPcgRecord,
  encodePcgCanonicalJson,
  failPcg,
  pcgAssertBoundsXzMatch,
  pcgBoundsXzOverlaps,
  pcgCanonicalChunkPath,
  pcgCanonicalHlodPath,
  pcgCanonicalPagePath,
  pcgCellBounds,
  pcgCellKey,
  pcgCellToPage,
  pcgCompareCoord,
  pcgCompareTileAddr,
  pcgContainsBounds3,
  pcgHlodSpanForLevel,
  pcgNormZero,
  pcgSha256Hex,
  pcgTileBounds,
  pcgTileKey,
  pcgValidateBounds3,
  readPcgArtifactList,
  type PcgArtifactRef,
  type PcgBounds3,
  type PcgBoundsXz,
  type PcgCoord2,
  type PcgTileAddress,
} from './pcgTile.ts';
import {
  pcgComparePlacement,
  pcgComparePlacementRef,
  pcgOwnerPageKey,
  readPcgPlacement,
  readPcgPlacementRef,
  type PcgPlacement,
  type PcgPlacementRef,
} from './pcgPlacement.ts';

export interface PcgPageLocator {
  readonly px: number;
  readonly pz: number;
  readonly path: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
}

export interface PcgMacroIndex {
  readonly schemaVersion: typeof PCG_SCHEMA_VERSION;
  readonly worldId: string;
  readonly coordinateSystem: typeof PCG_COORDINATE_SYSTEM;
  readonly ownership: typeof PCG_OWNERSHIP_RULE;
  readonly baseTileSizeM: number;
  readonly hlodSpansM: readonly [64, 256, 1024, 4096];
  readonly cellsPerPageAxis: number;
  readonly worldBounds: PcgBounds3;
  readonly pages: readonly PcgPageLocator[];
}

export interface PcgChunkRecord {
  readonly cx: number;
  readonly cz: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly artifacts: readonly PcgArtifactRef[];
  readonly placements: readonly PcgPlacement[];
  readonly placementRefs: readonly PcgPlacementRef[];
}

export interface PcgHlodRecord {
  readonly level: number;
  readonly tx: number;
  readonly tz: number;
  readonly spanM: number;
  readonly maxErrorM: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly children: readonly PcgTileAddress[];
  readonly artifacts: readonly PcgArtifactRef[];
}

export interface PcgRegionPage {
  readonly schemaVersion: typeof PCG_SCHEMA_VERSION;
  readonly worldId: string;
  readonly px: number;
  readonly pz: number;
  readonly baseTileSizeM: number;
  readonly cellsPerPageAxis: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly chunks: readonly PcgChunkRecord[];
  readonly hlod: readonly PcgHlodRecord[];
}

export const PCG_PAGE_LOCATOR_WIRE = {
  px: wireRequired('finite'),
  pz: wireRequired('finite'),
  path: wireRequired('text'),
  digest: wireRequired('text'),
  byteLength: wireRequired('count'),
  boundsMin: wireRequired('vec3'),
  boundsMax: wireRequired('vec3'),
} as const satisfies WireTable;

export const PCG_MACRO_INDEX_WIRE = {
  schemaVersion: wireRequired('const', PCG_SCHEMA_VERSION),
  worldId: wireRequired('text'),
  coordinateSystem: wireRequired('const', PCG_COORDINATE_SYSTEM),
  ownership: wireRequired('const', PCG_OWNERSHIP_RULE),
  baseTileSizeM: wireRequired('positive'),
  hlodSpansM: wireRequired('list'),
  cellsPerPageAxis: wireRequired('count'),
  worldBounds: wireRequired('record'),
  pages: wireRequired('list'),
} as const satisfies WireTable;

export const PCG_CHUNK_WIRE = {
  cx: wireRequired('finite'),
  cz: wireRequired('finite'),
  boundsMin: wireRequired('vec3'),
  boundsMax: wireRequired('vec3'),
  artifacts: wireRequired('list'),
  placements: wireRequired('list'),
  placementRefs: wireRequired('list'),
} as const satisfies WireTable;

export const PCG_HLOD_WIRE = {
  level: wireRequired('index'),
  tx: wireRequired('finite'),
  tz: wireRequired('finite'),
  spanM: wireRequired('positive'),
  maxErrorM: wireRequired('nonneg'),
  boundsMin: wireRequired('vec3'),
  boundsMax: wireRequired('vec3'),
  children: wireRequired('list'),
  artifacts: wireRequired('list'),
} as const satisfies WireTable;

export const PCG_REGION_PAGE_WIRE = {
  schemaVersion: wireRequired('const', PCG_SCHEMA_VERSION),
  worldId: wireRequired('text'),
  px: wireRequired('finite'),
  pz: wireRequired('finite'),
  baseTileSizeM: wireRequired('positive'),
  cellsPerPageAxis: wireRequired('count'),
  boundsMin: wireRequired('vec3'),
  boundsMax: wireRequired('vec3'),
  chunks: wireRequired('list'),
  hlod: wireRequired('list'),
} as const satisfies WireTable;

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const readPageLocator = (
  value: unknown,
  label: string,
  pageSpanM: number,
  worldBounds: PcgBounds3,
): PcgPageLocator => {
  const rec = checkPcgRecord(value, PCG_PAGE_LOCATOR_WIRE, label);
  const px = assertPcgI32(rec.px, `${label}.px`);
  const pz = assertPcgI32(rec.pz, `${label}.pz`);
  const bounds = pcgValidateBounds3(rec.boundsMin, rec.boundsMax, `${label}.bounds`);
  pcgAssertBoundsXzMatch(bounds, pcgCellBounds(px, pz, pageSpanM), label);
  if (!pcgContainsBounds3(worldBounds, bounds)) failPcg(`${label} bounds exceed worldBounds`);
  const byteLength = assertPcgU32(rec.byteLength, `${label}.byteLength`);
  if (byteLength === 0) failPcg(`${label}.byteLength must be positive`);
  return {
    px,
    pz,
    path: assertPcgSafePath(rec.path, `${label}.path`),
    digest: assertPcgDigest(rec.digest, `${label}.digest`),
    byteLength,
    boundsMin: bounds.min,
    boundsMax: bounds.max,
  };
};

export const readPcgMacroIndex = (value: unknown): PcgMacroIndex => {
  const rec = checkPcgRecord(value, PCG_MACRO_INDEX_WIRE, 'macro');
  const spans = rec.hlodSpansM as readonly unknown[];
  if (spans.length !== PCG_HLOD_SPANS_M.length || PCG_HLOD_SPANS_M.some((s, i) => spans[i] !== s))
    failPcg('macro.hlodSpansM must match [64, 256, 1024, 4096]');
  const baseTileSizeM = assertPcgU32(rec.baseTileSizeM, 'macro.baseTileSizeM');
  if (baseTileSizeM !== PCG_HLOD_SPANS_M[0])
    failPcg(`macro.baseTileSizeM must equal ${PCG_HLOD_SPANS_M[0]}`);
  const cellsPerPageAxis = assertPcgU32(rec.cellsPerPageAxis, 'macro.cellsPerPageAxis');
  const wbRec = checkPcgRecord(
    rec.worldBounds,
    { min: wireRequired('vec3'), max: wireRequired('vec3') },
    'macro.worldBounds',
  );
  const worldBounds = pcgValidateBounds3(wbRec.min, wbRec.max, 'macro.worldBounds');
  const pageSpanM = baseTileSizeM * cellsPerPageAxis;
  const rawPages = rec.pages as readonly unknown[];
  const pages: PcgPageLocator[] = [];
  const paths = new Set<string>();
  for (let i = 0; i < rawPages.length; i += 1) {
    const loc = readPageLocator(rawPages[i], `macro.pages[${i}]`, pageSpanM, worldBounds);
    if (i > 0 && pcgCompareCoord([pages[i - 1]!.px, pages[i - 1]!.pz], [loc.px, loc.pz]) >= 0)
      failPcg('macro.pages must be sorted and unique by (pz, px)');
    if (paths.has(loc.path)) failPcg(`macro.pages has duplicate path '${loc.path}'`);
    paths.add(loc.path);
    pages.push(loc);
  }
  return {
    schemaVersion: PCG_SCHEMA_VERSION,
    worldId: rec.worldId as string,
    coordinateSystem: PCG_COORDINATE_SYSTEM,
    ownership: PCG_OWNERSHIP_RULE,
    baseTileSizeM,
    hlodSpansM: PCG_HLOD_SPANS_M,
    cellsPerPageAxis,
    worldBounds,
    pages,
  };
};

const readChunkRecord = (
  value: unknown,
  label: string,
  pageCoord: PcgCoord2,
  baseTileSizeM: number,
  cellsPerPageAxis: number,
  pageBounds: PcgBounds3,
): PcgChunkRecord => {
  const rec = checkPcgRecord(value, PCG_CHUNK_WIRE, label);
  const cx = assertPcgI32(rec.cx, `${label}.cx`);
  const cz = assertPcgI32(rec.cz, `${label}.cz`);
  const [ownerPx, ownerPz] = pcgCellToPage(cx, cz, cellsPerPageAxis);
  if (ownerPx !== pageCoord[0] || ownerPz !== pageCoord[1])
    failPcg(
      `${label} (${cx},${cz}) belongs to page (${ownerPx},${ownerPz}), not (${pageCoord[0]},${pageCoord[1]})`,
    );
  const bounds = pcgValidateBounds3(rec.boundsMin, rec.boundsMax, `${label}.bounds`);
  pcgAssertBoundsXzMatch(bounds, pcgCellBounds(cx, cz, baseTileSizeM), label);
  if (!pcgContainsBounds3(pageBounds, bounds)) failPcg(`${label} bounds exceed page bounds`);
  const artifacts = readPcgArtifactList(rec.artifacts, `${label}.artifacts`, bounds, true);
  const rawPlacements = rec.placements as readonly unknown[];
  const placements: PcgPlacement[] = [];
  for (let i = 0; i < rawPlacements.length; i += 1) {
    const p = readPcgPlacement(
      rawPlacements[i],
      [cx, cz],
      baseTileSizeM,
      `${label}.placements[${i}]`,
    );
    if (i > 0 && pcgComparePlacement(placements[i - 1]!, p) >= 0)
      failPcg(`${label}.placements must be sorted and unique by (ownerCell, id)`);
    placements.push(p);
  }
  const rawRefs = rec.placementRefs as readonly unknown[];
  const placementRefs: PcgPlacementRef[] = [];
  for (let i = 0; i < rawRefs.length; i += 1) {
    const ref = readPcgPlacementRef(rawRefs[i], [cx, cz], `${label}.placementRefs[${i}]`);
    if (i > 0 && pcgComparePlacementRef(placementRefs[i - 1]!, ref) >= 0)
      failPcg(`${label}.placementRefs must be sorted and unique by (ownerCell, id)`);
    placementRefs.push(ref);
  }
  return {
    cx,
    cz,
    boundsMin: bounds.min,
    boundsMax: bounds.max,
    artifacts,
    placements,
    placementRefs,
  };
};

const readHlodRecord = (
  value: unknown,
  label: string,
  pageBounds: PcgBounds3,
  pageSpanM: number,
): PcgHlodRecord => {
  const rec = checkPcgRecord(value, PCG_HLOD_WIRE, label);
  const level = assertPcgU32(rec.level, `${label}.level`);
  if (level === 0) failPcg(`${label}.level 0 is reserved for chunk records`);
  const expectedSpan = pcgHlodSpanForLevel(level);
  if (expectedSpan === undefined) failPcg(`${label}.level ${level} is out of range`);
  const spanM = assertPcgU32(rec.spanM, `${label}.spanM`);
  if (spanM !== expectedSpan) failPcg(`${label}.spanM ${spanM} must equal ${expectedSpan}`);
  const tx = assertPcgI32(rec.tx, `${label}.tx`);
  const tz = assertPcgI32(rec.tz, `${label}.tz`);
  const parentKey = pcgTileKey({ level, tx, tz });
  const bounds = pcgValidateBounds3(rec.boundsMin, rec.boundsMax, `${label}.bounds`);
  pcgAssertBoundsXzMatch(bounds, pcgCellBounds(tx, tz, spanM), label);
  const rawChildren = rec.children as readonly unknown[];
  const children: PcgTileAddress[] = [];
  for (let i = 0; i < rawChildren.length; i += 1) {
    const c = checkPcgRecord(rawChildren[i], PCG_TILE_ADDR_WIRE, `${label}.children[${i}]`);
    const child: PcgTileAddress = {
      level: assertPcgU32(c.level, `${label}.children[${i}].level`),
      tx: assertPcgI32(c.tx, `${label}.children[${i}].tx`),
      tz: assertPcgI32(c.tz, `${label}.children[${i}].tz`),
    };
    if (i > 0 && pcgCompareTileAddr(children[i - 1]!, child) >= 0)
      failPcg(`${label}.children must be sorted and unique`);
    const childSpan = pcgHlodSpanForLevel(child.level);
    if (childSpan === undefined) failPcg(`${label}.children[${i}].level is out of range`);
    const childKey = pcgTileKey(child);
    if (childKey === parentKey) failPcg(`HLOD self-cycle detected at tile '${parentKey}'`);
    if (child.level >= level)
      failPcg(`HLOD cycle or invalid level descent '${parentKey}' -> '${childKey}'`);
    const childBounds = pcgTileBounds(child, bounds.min[1], bounds.max[1]);
    if (!pcgContainsBounds3(bounds, childBounds))
      failPcg(`${label}.children[${i}] lies outside parent tile bounds`);
    children.push(child);
  }
  const artifacts = readPcgArtifactList(
    rec.artifacts,
    `${label}.artifacts`,
    { min: bounds.min, max: bounds.max },
    false,
  );
  if (spanM <= pageSpanM && !pcgContainsBounds3(pageBounds, bounds))
    failPcg(`${label} bounds exceed page bounds`);
  return {
    level,
    tx,
    tz,
    spanM,
    maxErrorM: pcgNormZero(rec.maxErrorM as number),
    boundsMin: bounds.min,
    boundsMax: bounds.max,
    children,
    artifacts,
  };
};

const assertHlodClosure = (
  hlodByKey: ReadonlyMap<string, PcgHlodRecord>,
  chunkKeys: ReadonlySet<string>,
): void => {
  for (const [parentKey, node] of hlodByKey) {
    for (const child of node.children) {
      const childKey = pcgTileKey(child);
      if (child.level === 0) {
        if (!chunkKeys.has(childKey))
          failPcg(`HLOD tile '${parentKey}' references missing chunk child '${childKey}'`);
      } else if (!hlodByKey.has(childKey)) {
        failPcg(`HLOD tile '${parentKey}' references missing HLOD child '${childKey}'`);
      }
    }
  }
};

const readPageChunks = (
  rawChunks: readonly unknown[],
  macro: PcgMacroIndex,
  px: number,
  pz: number,
  pageBounds: PcgBounds3,
): readonly PcgChunkRecord[] => {
  const maxChunks = macro.cellsPerPageAxis * macro.cellsPerPageAxis;
  if (rawChunks.length > maxChunks) failPcg(`page.chunks exceeds capacity ${maxChunks}`);
  const chunks: PcgChunkRecord[] = [];
  const placementIds = new Set<string>();
  const ownerLookup = new Map<string, Set<string>>();
  for (let i = 0; i < rawChunks.length; i += 1) {
    const ch = readChunkRecord(
      rawChunks[i],
      `page.chunks[${i}]`,
      [px, pz],
      macro.baseTileSizeM,
      macro.cellsPerPageAxis,
      pageBounds,
    );
    if (i > 0 && pcgCompareCoord([chunks[i - 1]!.cx, chunks[i - 1]!.cz], [ch.cx, ch.cz]) >= 0)
      failPcg('page.chunks must be sorted and unique by (cz, cx)');
    const cellIds = new Set<string>();
    for (const p of ch.placements) {
      if (placementIds.has(p.id)) failPcg(`duplicate placement ID '${p.id}'`);
      placementIds.add(p.id);
      cellIds.add(p.id);
    }
    ownerLookup.set(pcgCellKey(ch.cx, ch.cz), cellIds);
    chunks.push(ch);
  }
  assertSamePageOwners(chunks, px, pz, macro.cellsPerPageAxis, ownerLookup);
  return chunks;
};

const assertSamePageOwners = (
  chunks: readonly PcgChunkRecord[],
  px: number,
  pz: number,
  cellsPerPageAxis: number,
  ownerLookup: ReadonlyMap<string, ReadonlySet<string>>,
): void => {
  const pageKey = pcgCellKey(px, pz);
  for (const ch of chunks) {
    for (const ref of ch.placementRefs) {
      if (pcgOwnerPageKey(ref.ownerCell, cellsPerPageAxis) !== pageKey) continue;
      if (!ownerLookup.get(pcgCellKey(ref.ownerCell[0], ref.ownerCell[1]))?.has(ref.id))
        failPcg(
          `placementRef '${ref.id}' references absent owner (${ref.ownerCell[0]},${ref.ownerCell[1]})`,
        );
    }
  }
};

const assertPageBoundsMatch = (
  pageBounds: PcgBounds3,
  locator: PcgPageLocator,
  px: number,
  pz: number,
  pageSpanM: number,
): void => {
  pcgAssertBoundsXzMatch(pageBounds, pcgCellBounds(px, pz, pageSpanM), 'page');
  const locBounds = { min: locator.boundsMin, max: locator.boundsMax };
  if (!pcgContainsBounds3(locBounds, pageBounds) || !pcgContainsBounds3(pageBounds, locBounds))
    failPcg('page bounds do not match macro locator bounds');
};

export const readPcgRegionPage = (
  value: unknown,
  macro: PcgMacroIndex,
  locator: PcgPageLocator,
): PcgRegionPage => {
  const rec = checkPcgRecord(value, PCG_REGION_PAGE_WIRE, 'page');
  if (rec.worldId !== macro.worldId) failPcg('page.worldId does not match macro.worldId');
  const px = assertPcgI32(rec.px, 'page.px');
  const pz = assertPcgI32(rec.pz, 'page.pz');
  if (px !== locator.px || pz !== locator.pz)
    failPcg(`page coord (${px},${pz}) mismatches locator (${locator.px},${locator.pz})`);
  if (rec.baseTileSizeM !== macro.baseTileSizeM || rec.cellsPerPageAxis !== macro.cellsPerPageAxis)
    failPcg('page grid config does not match macro');
  const pageSpanM = macro.baseTileSizeM * macro.cellsPerPageAxis;
  const pageBounds = pcgValidateBounds3(rec.boundsMin, rec.boundsMax, 'page.bounds');
  assertPageBoundsMatch(pageBounds, locator, px, pz, pageSpanM);
  const chunks = readPageChunks(rec.chunks as readonly unknown[], macro, px, pz, pageBounds);
  const rawHlod = rec.hlod as readonly unknown[];
  const hlod: PcgHlodRecord[] = [];
  for (let i = 0; i < rawHlod.length; i += 1) {
    const h = readHlodRecord(rawHlod[i], `page.hlod[${i}]`, pageBounds, pageSpanM);
    if (i > 0 && pcgCompareTileAddr(hlod[i - 1]!, h) >= 0)
      failPcg('page.hlod must be sorted and unique by (level, tz, tx)');
    hlod.push(h);
  }
  return {
    schemaVersion: PCG_SCHEMA_VERSION,
    worldId: macro.worldId,
    px,
    pz,
    baseTileSizeM: macro.baseTileSizeM,
    cellsPerPageAxis: macro.cellsPerPageAxis,
    boundsMin: pageBounds.min,
    boundsMax: pageBounds.max,
    chunks,
    hlod,
  };
};

/** O(log P) binary search over sorted sparse page locators. */
export const locatePcgPage = (
  macro: PcgMacroIndex,
  px: number,
  pz: number,
): PcgPageLocator | undefined => {
  let lo = 0;
  let hi = macro.pages.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const p = macro.pages[mid]!;
    const cmp = pcgCompareCoord([p.px, p.pz], [px, pz]);
    if (cmp === 0) return p;
    if (cmp < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
};

const findChunkInPage = (
  page: PcgRegionPage,
  cx: number,
  cz: number,
): PcgChunkRecord | undefined => {
  let lo = 0;
  let hi = page.chunks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const c = page.chunks[mid]!;
    const cmp = pcgCompareCoord([c.cx, c.cz], [cx, cz]);
    if (cmp === 0) return c;
    if (cmp < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
};

export const decodePcgPageBytes = (
  bytes: Uint8Array,
  macro: PcgMacroIndex,
  locator: PcgPageLocator,
): PcgRegionPage => {
  if (bytes.byteLength !== locator.byteLength)
    failPcg(`page byteLength ${bytes.byteLength} mismatches locator ${locator.byteLength}`);
  const actualDigest = pcgSha256Hex(bytes);
  if (actualDigest !== locator.digest)
    failPcg(`page digest ${actualDigest} mismatches locator ${locator.digest}`);
  const parsed: unknown = JSON.parse(UTF8_DECODER.decode(bytes));
  return readPcgRegionPage(parsed, macro, locator);
};

export const encodePcgRegionPage = (
  page: PcgRegionPage,
): { readonly bytes: Uint8Array; readonly byteLength: number; readonly digest: string } => {
  const bytes = encodePcgCanonicalJson(page);
  return { bytes, byteLength: bytes.byteLength, digest: pcgSha256Hex(bytes) };
};

export const encodePcgMacroIndex = (macro: PcgMacroIndex): Uint8Array =>
  encodePcgCanonicalJson(macro);

/** Reads a single tile `(cx, cz)` via at most one page fetch, with zero global listing. */
export const readPcgTile = (
  macro: PcgMacroIndex,
  readPageBytes: (path: string) => Uint8Array | undefined,
  cx: number,
  cz: number,
): PcgChunkRecord | undefined => {
  const [px, pz] = pcgCellToPage(cx, cz, macro.cellsPerPageAxis);
  const locator = locatePcgPage(macro, px, pz);
  if (!locator) return undefined;
  const bytes = readPageBytes(locator.path);
  if (!bytes) failPcg(`missing page payload at '${locator.path}'`);
  const page = decodePcgPageBytes(bytes, macro, locator);
  return findChunkInPage(page, cx, cz);
};

interface PcgIndexedRef {
  readonly id: string;
  readonly cx: number;
  readonly cz: number;
  readonly ownerCell: PcgCoord2;
}

const axisOverlapsHalfOpen = (
  min: number,
  max: number,
  cellMin: number,
  cellMax: number,
): boolean => (max > min ? min < cellMax && max > cellMin : min >= cellMin && min < cellMax);

const footprintOverlapsCell = (fp: PcgBoundsXz, cell: PcgBoundsXz): boolean =>
  fp.maxX > fp.minX && fp.maxZ > fp.minZ
    ? pcgBoundsXzOverlaps(fp, cell)
    : axisOverlapsHalfOpen(fp.minX, fp.maxX, cell.minX, cell.maxX) &&
      axisOverlapsHalfOpen(fp.minZ, fp.maxZ, cell.minZ, cell.maxZ);

const lowerBoundNum = (values: readonly number[], target: number): number => {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const indexChunksByRow = (
  pages: readonly PcgRegionPage[],
): {
  readonly rowZs: readonly number[];
  readonly rowCxs: ReadonlyMap<number, readonly number[]>;
} => {
  const rows = new Map<number, number[]>();
  for (const page of pages) {
    for (const ch of page.chunks) {
      const list = rows.get(ch.cz);
      if (list) list.push(ch.cx);
      else rows.set(ch.cz, [ch.cx]);
    }
  }
  const rowZs = [...rows.keys()].sort((a, b) => a - b);
  for (const list of rows.values()) list.sort((a, b) => a - b);
  return { rowZs, rowCxs: rows };
};

const collectPageRecords = (
  page: PcgRegionPage,
  allPlacements: Map<string, PcgPlacement>,
  globalRefs: PcgIndexedRef[],
  chunkKeys: Set<string>,
  hlodByKey: Map<string, PcgHlodRecord>,
): void => {
  for (const ch of page.chunks) {
    const chunkKey = pcgTileKey({ level: 0, tx: ch.cx, tz: ch.cz });
    if (chunkKeys.has(chunkKey)) failPcg(`duplicate global chunk address '${chunkKey}'`);
    chunkKeys.add(chunkKey);
    for (const p of ch.placements) {
      if (allPlacements.has(p.id)) failPcg(`duplicate global placement ID '${p.id}'`);
      allPlacements.set(p.id, p);
    }
    for (const ref of ch.placementRefs) {
      globalRefs.push({ id: ref.id, cx: ch.cx, cz: ch.cz, ownerCell: ref.ownerCell });
    }
  }
  for (const h of page.hlod) {
    const hlodKey = pcgTileKey(h);
    if (hlodByKey.has(hlodKey)) failPcg(`duplicate global HLOD tile address '${hlodKey}'`);
    hlodByKey.set(hlodKey, h);
  }
};

const assertPlacementRefsMatchFootprints = (
  allPlacements: ReadonlyMap<string, PcgPlacement>,
  globalRefs: readonly PcgIndexedRef[],
  baseTileSizeM: number,
): Map<string, Set<string>> => {
  const refsByPlacement = new Map<string, Set<string>>();
  for (const ref of globalRefs) {
    const owner = allPlacements.get(ref.id);
    if (
      !owner ||
      owner.ownerCell[0] !== ref.ownerCell[0] ||
      owner.ownerCell[1] !== ref.ownerCell[1]
    ) {
      failPcg(
        `placementRef '${ref.id}' in cell (${ref.cx},${ref.cz}) references absent owner (${ref.ownerCell[0]},${ref.ownerCell[1]})`,
      );
    }
    if (!footprintOverlapsCell(owner.footprint, pcgCellBounds(ref.cx, ref.cz, baseTileSizeM))) {
      failPcg(
        `placementRef '${ref.id}' in cell (${ref.cx},${ref.cz}) does not overlap owner (${owner.ownerCell[0]},${owner.ownerCell[1]}) footprint`,
      );
    }
    let cells = refsByPlacement.get(ref.id);
    if (!cells) {
      cells = new Set<string>();
      refsByPlacement.set(ref.id, cells);
    }
    cells.add(pcgCellKey(ref.cx, ref.cz));
  }
  return refsByPlacement;
};

const assertRowOverlapsReferenced = (
  p: PcgPlacement,
  cz: number,
  cxs: readonly number[],
  minCx: number,
  maxCx: number,
  baseTileSizeM: number,
  refCells: ReadonlySet<string> | undefined,
): void => {
  const [ownerCx, ownerCz] = p.ownerCell;
  for (let ci = lowerBoundNum(cxs, minCx); ci < cxs.length; ci += 1) {
    const cx = cxs[ci]!;
    if (cx > maxCx) break;
    if (cx === ownerCx && cz === ownerCz) continue;
    if (!footprintOverlapsCell(p.footprint, pcgCellBounds(cx, cz, baseTileSizeM))) continue;
    if (!refCells?.has(pcgCellKey(cx, cz))) {
      failPcg(
        `placement '${p.id}' owned by (${ownerCx},${ownerCz}) is missing placementRef in overlapping cell (${cx},${cz})`,
      );
    }
  }
};

const assertPlacementOwnership = (
  pages: readonly PcgRegionPage[],
  allPlacements: ReadonlyMap<string, PcgPlacement>,
  globalRefs: readonly PcgIndexedRef[],
  baseTileSizeM: number,
): void => {
  const refsByPlacement = assertPlacementRefsMatchFootprints(
    allPlacements,
    globalRefs,
    baseTileSizeM,
  );
  const { rowZs, rowCxs } = indexChunksByRow(pages);
  for (const p of allPlacements.values()) {
    const fp = p.footprint;
    const minCx = Math.floor(fp.minX / baseTileSizeM);
    const minCz = Math.floor(fp.minZ / baseTileSizeM);
    const maxCx = fp.maxX > fp.minX ? Math.ceil(fp.maxX / baseTileSizeM) - 1 : minCx;
    const maxCz = fp.maxZ > fp.minZ ? Math.ceil(fp.maxZ / baseTileSizeM) - 1 : minCz;
    const refCells = refsByPlacement.get(p.id);
    for (let ri = lowerBoundNum(rowZs, minCz); ri < rowZs.length; ri += 1) {
      const cz = rowZs[ri]!;
      if (cz > maxCz) break;
      assertRowOverlapsReferenced(p, cz, rowCxs.get(cz)!, minCx, maxCx, baseTileSizeM, refCells);
    }
  }
};

/** Validates all pages in a sparse index, global placement ownership and HLOD closure. */
export const validatePcgIndex = (
  macro: PcgMacroIndex,
  pagesByPath: ReadonlyMap<string, Uint8Array>,
): readonly PcgRegionPage[] => {
  const pages: PcgRegionPage[] = [];
  const allPlacements = new Map<string, PcgPlacement>();
  const globalRefs: PcgIndexedRef[] = [];
  const chunkKeys = new Set<string>();
  const hlodByKey = new Map<string, PcgHlodRecord>();
  for (const loc of macro.pages) {
    const bytes = pagesByPath.get(loc.path);
    if (!bytes) failPcg(`missing page payload at '${loc.path}'`);
    const page = decodePcgPageBytes(bytes, macro, loc);
    collectPageRecords(page, allPlacements, globalRefs, chunkKeys, hlodByKey);
    pages.push(page);
  }
  assertPlacementOwnership(pages, allPlacements, globalRefs, macro.baseTileSizeM);
  assertHlodClosure(hlodByKey, chunkKeys);
  return pages;
};

const ZERO_DIGEST = '0'.repeat(64);
const ARCH_DIGEST = 'a'.repeat(64);

const makeSampleArtifacts = (
  cx: number,
  cz: number,
  minY: number,
  maxY: number,
): PcgArtifactRef[] => {
  const b = pcgCellBounds(cx, cz, 64);
  const mk = (
    kind: PcgArtifactRef['kind'],
    layout: PcgArtifactRef['layout'],
    byteLength: number,
  ): PcgArtifactRef => ({
    kind,
    path: pcgCanonicalChunkPath(cx, cz, kind),
    layout,
    codec: 'raw',
    byteLength,
    digest: ZERO_DIGEST,
    boundsMin: [b.minX, minY, b.minZ],
    boundsMax: [b.maxX, maxY, b.maxZ],
  });
  return [
    mk('height', 'column_top_u16', 8192),
    mk('mesh', 'gltf_glb_v2', 4096),
    mk('nav', 'nav_bitmask_u8', 512),
  ];
};

const makeSamplePlacement = (id: string, cx: number, cz: number): PcgPlacement => {
  const b = pcgCellBounds(cx, cz, 64);
  return {
    id,
    ownerCell: [cx, cz],
    archetypeHash: ARCH_DIGEST,
    localTransform: { position: [62, 12, 10], scale: [1, 1, 1] },
    rotation: [0, 0, 0, 1],
    seed: 7,
    variantId: 2,
    footprint: { minX: b.minX + 60, minZ: b.minZ + 8, maxX: b.minX + 66, maxZ: b.minZ + 14 },
    skirt: 0.5,
    collision: { mode: 'aabb', boundsMin: [-2, 0, -2], boundsMax: [2, 6, 2] },
    interiorPropsRefs: [
      {
        id: 'hearth',
        archetypeHash: 'b'.repeat(64),
        path: 'archetypes/hearth.glb',
        maxDistanceM: 48,
      },
    ],
  };
};

const makeVectorBundle = () => {
  const baseTileSizeM = 64;
  const cellsPerPageAxis = 16;
  const mkPage = (
    px: number,
    pz: number,
    chunks: PcgChunkRecord[],
    hlod: PcgHlodRecord[] = [],
  ): PcgRegionPage => {
    const b = pcgCellBounds(px, pz, baseTileSizeM * cellsPerPageAxis);
    return {
      schemaVersion: PCG_SCHEMA_VERSION,
      worldId: 'conformance_16km',
      px,
      pz,
      baseTileSizeM,
      cellsPerPageAxis,
      boundsMin: [b.minX, -64, b.minZ],
      boundsMax: [b.maxX, 256, b.maxZ],
      chunks,
      hlod,
    };
  };
  const negChunk: PcgChunkRecord = {
    cx: -1,
    cz: 0,
    boundsMin: [-64, 0, 0],
    boundsMax: [0, 64, 64],
    artifacts: makeSampleArtifacts(-1, 0, 0, 64),
    placements: [makeSamplePlacement('hall_seam', -1, 0)],
    placementRefs: [],
  };
  const posChunk: PcgChunkRecord = {
    cx: 0,
    cz: 0,
    boundsMin: [0, 0, 0],
    boundsMax: [64, 64, 64],
    artifacts: makeSampleArtifacts(0, 0, 0, 64),
    placements: [],
    placementRefs: [{ id: 'hall_seam', ownerCell: [-1, 0] }],
  };
  const hlod0: PcgHlodRecord = {
    level: 3,
    tx: 0,
    tz: 0,
    spanM: 256,
    maxErrorM: 0.5,
    boundsMin: [0, 0, 0],
    boundsMax: [256, 64, 256],
    children: [{ level: 0, tx: 0, tz: 0 }],
    artifacts: [
      {
        kind: 'mesh',
        path: pcgCanonicalHlodPath(3, 0, 0, 'mesh'),
        layout: 'gltf_glb_v2',
        codec: 'meshopt',
        byteLength: 2048,
        digest: ZERO_DIGEST,
        boundsMin: [0, 0, 0],
        boundsMax: [256, 64, 256],
      },
    ],
  };
  const pNeg = mkPage(-1, 0, [negChunk]);
  const pPos = mkPage(0, 0, [posChunk], [hlod0]);
  const encNeg = encodePcgRegionPage(pNeg);
  const encPos = encodePcgRegionPage(pPos);
  const pages: PcgPageLocator[] = [
    {
      px: -1,
      pz: 0,
      path: pcgCanonicalPagePath(-1, 0),
      digest: encNeg.digest,
      byteLength: encNeg.byteLength,
      boundsMin: pNeg.boundsMin,
      boundsMax: pNeg.boundsMax,
    },
    {
      px: 0,
      pz: 0,
      path: pcgCanonicalPagePath(0, 0),
      digest: encPos.digest,
      byteLength: encPos.byteLength,
      boundsMin: pPos.boundsMin,
      boundsMax: pPos.boundsMax,
    },
  ];
  const macro: PcgMacroIndex = {
    schemaVersion: PCG_SCHEMA_VERSION,
    worldId: 'conformance_16km',
    coordinateSystem: PCG_COORDINATE_SYSTEM,
    ownership: PCG_OWNERSHIP_RULE,
    baseTileSizeM,
    hlodSpansM: PCG_HLOD_SPANS_M,
    cellsPerPageAxis,
    worldBounds: { min: [-8192, -64, -8192], max: [8192, 256, 8192] },
    pages,
  };
  return { macro, pNeg, pPos, encNeg, encPos };
};

export interface PcgInvalidVector {
  readonly name: string;
  readonly expected: RegExp;
  readonly run: () => void;
}

const makeSampleHlod = (
  level: number,
  tx: number,
  tz: number,
  children: readonly PcgTileAddress[],
): PcgHlodRecord => {
  const spanM = pcgHlodSpanForLevel(level)!;
  const b = pcgCellBounds(tx, tz, spanM);
  const boundsMin: readonly [number, number, number] = [b.minX, 0, b.minZ];
  const boundsMax: readonly [number, number, number] = [b.maxX, 64, b.maxZ];
  return {
    level,
    tx,
    tz,
    spanM,
    maxErrorM: Math.max(0, level - 1),
    boundsMin,
    boundsMax,
    children,
    artifacts: [
      {
        kind: 'mesh',
        path: pcgCanonicalHlodPath(level, tx, tz, 'mesh'),
        layout: 'gltf_glb_v2',
        codec: 'meshopt',
        byteLength: 2048,
        digest: ZERO_DIGEST,
        boundsMin,
        boundsMax,
      },
    ],
  };
};

const makeCrossPageInvalidVectors = (
  macro: PcgMacroIndex,
  pNeg: PcgRegionPage,
  pPos: PcgRegionPage,
  encNeg: { readonly bytes: Uint8Array },
  reEncode: (
    page: PcgRegionPage,
    idx: 0 | 1,
  ) => { readonly nextMacro: PcgMacroIndex; readonly enc: { readonly bytes: Uint8Array } },
): PcgInvalidVector[] => {
  const validateWithPos = (page: PcgRegionPage): void => {
    const { nextMacro, enc } = reEncode(page, 1);
    validatePcgIndex(
      nextMacro,
      new Map([
        [nextMacro.pages[0]!.path, encNeg.bytes],
        [nextMacro.pages[1]!.path, enc.bytes],
      ]),
    );
  };
  return [
    {
      name: 'missing_cross_cell_ref',
      expected:
        /placement 'hall_seam' owned by \(-1,0\) is missing placementRef in overlapping cell \(0,0\)/,
      run: () => validateWithPos({ ...pPos, chunks: [{ ...pPos.chunks[0]!, placementRefs: [] }] }),
    },
    {
      name: 'hlod_missing_intermediate_child',
      expected: /HLOD tile '4:0,0' references missing HLOD child '3:0,0'/,
      run: () =>
        validateWithPos({ ...pPos, hlod: [makeSampleHlod(4, 0, 0, [{ level: 3, tx: 0, tz: 0 }])] }),
    },
    {
      name: 'hlod_missing_chunk_child',
      expected: /HLOD tile '3:0,0' references missing chunk child '0:3,3'/,
      run: () =>
        validateWithPos({
          ...pPos,
          hlod: [{ ...pPos.hlod[0]!, children: [{ level: 0, tx: 3, tz: 3 }] }],
        }),
    },
    {
      name: 'hlod_invalid_descent',
      expected: /HLOD cycle or invalid level descent '3:0,0' -> '3:1,0'/,
      run: () => {
        const bad: PcgRegionPage = {
          ...pPos,
          hlod: [{ ...pPos.hlod[0]!, children: [{ level: 3, tx: 1, tz: 0 }] }],
        };
        const { nextMacro, enc } = reEncode(bad, 1);
        readPcgRegionPage(
          JSON.parse(UTF8_DECODER.decode(enc.bytes)),
          nextMacro,
          nextMacro.pages[1]!,
        );
      },
    },
    {
      name: 'hlod_duplicate_global_address',
      expected: /duplicate global HLOD tile address '5:-1,0'/,
      run: () => {
        const l5 = makeSampleHlod(5, -1, 0, []);
        const e0 = encodePcgRegionPage({ ...pNeg, hlod: [l5] });
        const e1 = encodePcgRegionPage({ ...pPos, hlod: [pPos.hlod[0]!, l5] });
        const nextMacro: PcgMacroIndex = {
          ...macro,
          pages: [
            { ...macro.pages[0]!, digest: e0.digest, byteLength: e0.byteLength },
            { ...macro.pages[1]!, digest: e1.digest, byteLength: e1.byteLength },
          ],
        };
        validatePcgIndex(
          nextMacro,
          new Map([
            [nextMacro.pages[0]!.path, e0.bytes],
            [nextMacro.pages[1]!.path, e1.bytes],
          ]),
        );
      },
    },
    {
      name: 'hlod_level_zero_record',
      expected: /level 0 is reserved for chunk records/,
      run: () => {
        const { nextMacro, enc } = reEncode({ ...pPos, hlod: [makeSampleHlod(0, 0, 0, [])] }, 1);
        readPcgRegionPage(
          JSON.parse(UTF8_DECODER.decode(enc.bytes)),
          nextMacro,
          nextMacro.pages[1]!,
        );
      },
    },
  ];
};

/** Portable valid and invalid conformance vectors for Three.js and Bevy runners. */
export const PCG_CONFORMANCE_VECTORS = (() => {
  const { macro, pNeg, pPos, encNeg, encPos } = makeVectorBundle();
  const reEncode = (page: PcgRegionPage, idx: 0 | 1) => {
    const enc = encodePcgRegionPage(page);
    const nextMacro: PcgMacroIndex = {
      ...macro,
      pages: macro.pages.map((loc, i) =>
        i === idx ? { ...loc, digest: enc.digest, byteLength: enc.byteLength } : loc,
      ),
    };
    return { nextMacro, enc };
  };
  const baseMap = (): Map<string, Uint8Array> =>
    new Map([
      [macro.pages[0]!.path, encNeg.bytes],
      [macro.pages[1]!.path, encPos.bytes],
    ]);
  const invalid: PcgInvalidVector[] = [
    {
      name: 'unknown_field',
      expected: /unknown field/,
      run: () => readPcgMacroIndex({ ...macro, legacy: true }),
    },
    {
      name: 'duplicate_placement_id',
      expected: /duplicate global placement ID/,
      run: () => {
        const dup: PcgRegionPage = {
          ...pPos,
          chunks: [{ ...pPos.chunks[0]!, placements: [makeSamplePlacement('hall_seam', 0, 0)] }],
        };
        const { nextMacro, enc } = reEncode(dup, 1);
        const m = new Map([
          [nextMacro.pages[0]!.path, encNeg.bytes],
          [nextMacro.pages[1]!.path, enc.bytes],
        ]);
        validatePcgIndex(nextMacro, m);
      },
    },
    {
      name: 'invalid_bounds',
      expected: /max\[0\] is below min\[0\]/,
      run: () =>
        readPcgMacroIndex({
          ...macro,
          worldBounds: { min: [100, 0, 0], max: [0, 10, 10] },
        }),
    },
    {
      name: 'absent_owner',
      expected: /absent owner/,
      run: () => {
        const bad: PcgRegionPage = {
          ...pPos,
          chunks: [{ ...pPos.chunks[0]!, placementRefs: [{ id: 'ghost', ownerCell: [-1, 0] }] }],
        };
        const { nextMacro, enc } = reEncode(bad, 1);
        const m = new Map([
          [nextMacro.pages[0]!.path, encNeg.bytes],
          [nextMacro.pages[1]!.path, enc.bytes],
        ]);
        validatePcgIndex(nextMacro, m);
      },
    },
    {
      name: 'hlod_cycle',
      expected: /cycle/,
      run: () => {
        const cyc: PcgRegionPage = {
          ...pPos,
          hlod: [{ ...pPos.hlod[0]!, children: [{ level: 3, tx: 0, tz: 0 }] }],
        };
        const { nextMacro, enc } = reEncode(cyc, 1);
        readPcgRegionPage(
          JSON.parse(UTF8_DECODER.decode(enc.bytes)),
          nextMacro,
          nextMacro.pages[1]!,
        );
      },
    },
    {
      name: 'invalid_path',
      expected: /invalid path/,
      run: () =>
        readPcgMacroIndex({
          ...macro,
          pages: [{ ...macro.pages[0]!, path: '../escape.page.json' }, macro.pages[1]!],
        }),
    },
    {
      name: 'length_mismatch',
      expected: /byteLength/,
      run: () =>
        decodePcgPageBytes(
          encPos.bytes.subarray(0, encPos.bytes.byteLength - 1),
          macro,
          macro.pages[1]!,
        ),
    },
    {
      name: 'hash_mismatch',
      expected: /digest/,
      run: () => {
        const bad = encPos.bytes.slice();
        bad[bad.length - 1] = bad[bad.length - 1]! === 125 ? 32 : 125;
        decodePcgPageBytes(bad, macro, macro.pages[1]!);
      },
    },
    {
      name: 'page_boundary_coord_mismatch',
      expected: /belongs to page/,
      run: () => {
        const bad: PcgRegionPage = {
          ...pNeg,
          chunks: [{ ...pNeg.chunks[0]!, cx: 0, cz: 0 }],
        };
        const { nextMacro, enc } = reEncode(bad, 0);
        decodePcgPageBytes(enc.bytes, nextMacro, nextMacro.pages[0]!);
      },
    },
    {
      name: 'missing_required_pair',
      expected: /missing required chunk artifact|requires paired/,
      run: () => {
        const bad: PcgRegionPage = {
          ...pNeg,
          chunks: [{ ...pNeg.chunks[0]!, artifacts: pNeg.chunks[0]!.artifacts.slice(0, 2) }],
        };
        const { nextMacro, enc } = reEncode(bad, 0);
        decodePcgPageBytes(enc.bytes, nextMacro, nextMacro.pages[0]!);
      },
    },
    {
      name: 'local_transform_out_of_cell',
      expected: /\[0, 64\)/,
      run: () => {
        const p = makeSamplePlacement('out', -1, 0);
        const bad: PcgRegionPage = {
          ...pNeg,
          chunks: [
            {
              ...pNeg.chunks[0]!,
              placements: [{ ...p, localTransform: { position: [64, 0, 0], scale: [1, 1, 1] } }],
            },
          ],
        };
        const { nextMacro, enc } = reEncode(bad, 0);
        decodePcgPageBytes(enc.bytes, nextMacro, nextMacro.pages[0]!);
      },
    },
    {
      name: 'non_unit_quaternion',
      expected: /unit quaternion/,
      run: () => {
        const p = makeSamplePlacement('quat', -1, 0);
        const bad: PcgRegionPage = {
          ...pNeg,
          chunks: [{ ...pNeg.chunks[0]!, placements: [{ ...p, rotation: [0, 0, 0, 2] }] }],
        };
        const { nextMacro, enc } = reEncode(bad, 0);
        decodePcgPageBytes(enc.bytes, nextMacro, nextMacro.pages[0]!);
      },
    },
    {
      name: 'unsafe_u32_seed',
      expected: /u32 integer/,
      run: () => {
        const p = makeSamplePlacement('seed', -1, 0);
        const bad: PcgRegionPage = {
          ...pNeg,
          chunks: [{ ...pNeg.chunks[0]!, placements: [{ ...p, seed: 0x1_0000_0000 }] }],
        };
        const { nextMacro, enc } = reEncode(bad, 0);
        decodePcgPageBytes(enc.bytes, nextMacro, nextMacro.pages[0]!);
      },
    },
    ...makeCrossPageInvalidVectors(macro, pNeg, pPos, encNeg, reEncode),
  ];
  return Object.freeze({
    valid: Object.freeze({ macro, pages: baseMap(), pNeg, pPos }),
    invalid: Object.freeze(invalid),
  });
})();
