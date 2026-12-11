import { terrainBaselineKey, type TerrainGapBaseline } from '../../src/audit/world/chunkPerf';
import { TERRAIN_GAP_BASELINE } from '../../src/audit/world/terrainGapBaseline';
import type { WorldProduct } from '../../src/compiler/world/contract';
import type { WorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import {
  collectTerrainSeamGaps,
  formatSeamGapRect,
} from '../../src/export/targets/gltf/world/worldSeal';

type TerrainChunk = Pick<WorldChunkArtifact, 'cx' | 'cz' | 'glbPath' | 'terrainSeal'>;

const chunkKey = (x: number, z: number): string => `${x}:${z}`;
const chunkId = (chunk: TerrainChunk): string => `c_${chunk.cx}_${chunk.cz}`;

const checkChunkTerrain = (chunk: TerrainChunk, bad: string[]): void => {
  chunk.terrainSeal.forEach((seal, tier) => {
    const label = `${chunk.glbPath}:lod${tier}`;
    if (seal.openRim) bad.push(`${label}:rim`);
    if (seal.invalidMesh || seal.missingFaces !== 0) bad.push(`${label}:exposed_faces`);
  });
};

const collectBoundaryGaps = (
  chunk: TerrainChunk,
  neighbor: TerrainChunk,
  side: 1 | 3,
  bad: string[],
  actual: Set<string>,
): void => {
  const boundary = `${chunkId(chunk)}:${chunkId(neighbor)}`;
  const { aligned, spans } = collectTerrainSeamGaps(chunk.terrainSeal, neighbor.terrainSeal, side);
  if (!aligned) bad.push(`${chunk.glbPath}:${neighbor.glbPath}:seam_unaligned`);
  for (const span of spans) {
    actual.add(`${boundary}:${span.lodA}:${span.lodB}:${formatSeamGapRect(span)}`);
  }
};

const expectedBaselineSpans = (
  worldBaseline: TerrainGapBaseline['worlds'][string] | undefined,
): ReadonlySet<string> => {
  const expected = new Set<string>();
  if (!worldBaseline) return expected;
  for (const [boundary, pairings] of Object.entries(worldBaseline)) {
    for (const [pairing, rects] of Object.entries(pairings)) {
      for (const rect of rects) expected.add(`${boundary}:${pairing}:${rect}`);
    }
  }
  return expected;
};

const compareSeamBaseline = (
  actual: ReadonlySet<string>,
  expected: ReadonlySet<string>,
  bad: string[],
): void => {
  for (const span of [...actual].sort()) {
    if (!expected.has(span)) bad.push(`seam_gap:${span}`);
  }
  for (const span of [...expected].sort()) {
    if (!actual.has(span)) bad.push(`stale_baseline:${span}`);
  }
};

const parseBaselineBoundary = (boundary: string, n: number) => {
  const match = /^c_(\d+)_(\d+):c_(\d+)_(\d+)$/.exec(boundary);
  if (!match) return undefined;
  const [x, z, nx, nz] = match.slice(1).map(Number) as [number, number, number, number];
  if (Math.max(x, z, nx, nz) >= n) return undefined;
  if (nx === x + 1 && nz === z) return { x, z, nx, nz, side: 1 as const };
  if (nx === x && nz === z + 1) return { x, z, nx, nz, side: 3 as const };
  return undefined;
};

const checkFixtureSpans = (
  product: WorldProduct,
  expected: TerrainGapBaseline['worlds'][string],
  buildChunk: (product: WorldProduct, cx: number, cz: number) => TerrainChunk,
): readonly string[] => {
  const chunks = new Map<string, TerrainChunk>();
  const bad: string[] = [];
  const chunk = (x: number, z: number): TerrainChunk => {
    const key = chunkKey(x, z);
    const existing = chunks.get(key);
    if (existing) return existing;
    const { cx, cz, glbPath, terrainSeal } = buildChunk(product, x, z);
    const evidence = { cx, cz, glbPath, terrainSeal };
    chunks.set(key, evidence);
    checkChunkTerrain(evidence, bad);
    return evidence;
  };
  const actual = new Set<string>();
  for (const boundary of Object.keys(expected)) {
    const pair = parseBaselineBoundary(boundary, product.heightfield.chunksPerAxis);
    if (!pair) {
      bad.push(`invalid_baseline_boundary:${boundary}`);
      continue;
    }
    const { x, z, nx, nz, side } = pair;
    collectBoundaryGaps(chunk(x, z), chunk(nx, nz), side, bad, actual);
  }
  compareSeamBaseline(actual, expectedBaselineSpans(expected), bad);
  return bad;
};

/** Reproduce the checked-in seam exceptions and reject keys orphaned by fixture edits. */
export const checkTerrainGapBaselineFixtures = (
  products: Iterable<WorldProduct>,
  buildChunk: (product: WorldProduct, cx: number, cz: number) => TerrainChunk,
  baseline: TerrainGapBaseline = TERRAIN_GAP_BASELINE,
): readonly string[] => {
  const missing = new Set(Object.keys(baseline.worlds));
  const bad: string[] = [];
  for (const product of products) {
    const key = terrainBaselineKey(product);
    const expected = baseline.worlds[key];
    if (!expected) continue;
    missing.delete(key);
    const violations = checkFixtureSpans(product, expected, buildChunk);
    for (const issue of violations) bad.push(`${key}:${issue}`);
  }
  for (const key of [...missing].sort()) bad.push(`stale_baseline_world:${key}`);
  return bad;
};
