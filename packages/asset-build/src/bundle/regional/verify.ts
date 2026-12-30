/**
 * Reads a generation against its own index, and runs the world gate on what it reads before it may
 * be published. It holds one line at a time and the tiles that still wait for their parent.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  regionalIndexFile,
  regionalContainerCursor,
  checkRegionalSections,
  regionalSupportOrder,
  joinRegionalFile,
  readRegionalHeader,
  readRegionalLine,
  regionalRecordFiles,
  regionalPartPaths,
  regionalTileKey,
} from '../../../../library/sdk/spec/regionalIndex';
import type {
  RegionalFileRef,
  RegionalHeader,
  RegionalPointer,
  RegionalPlacement,
  RegionalTileRecord,
} from '../../../../library/sdk/spec/regionalIndex';
import { voxelInputOf } from './voxels';
import { refuse } from './files';
import { assertGrounds, checkGroundHere, createWorldGate } from './gate';
import type { CheckGround, Built, GroundTask } from './gate';

/** As the engine names a digest. */
const sha256Of = (bytes: Uint8Array): string =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** One file on disk, against its own digest where it is a part. */
const readPiece = (directory: string, path: string, digest: string | undefined): Buffer => {
  const file = join(directory, path);
  if (!existsSync(file)) refuse(`${path} is missing`);
  const content = readFileSync(file);
  if (digest && sha256Of(content) !== digest) refuse(`${path} does not match its digest`);
  return content;
};

const readChecked = (directory: string, ref: RegionalFileRef): Uint8Array => {
  const { path, bytes, sha256, parts } = ref;
  if (!parts && existsSync(join(directory, path))) {
    const size = statSync(join(directory, path)).size;
    if (size !== bytes) refuse(`${path} holds ${size} of ${bytes} bytes`);
  }
  const content = joinRegionalFile(ref, (name, at) => readPiece(directory, name, parts?.[at]));
  if (content.length !== bytes) refuse(`${path} holds ${content.length} of ${bytes} bytes`);
  if (sha256Of(content) !== sha256) refuse(`${path} does not match its digest`);
  return content;
};

/** Claims the children of a tile from those that wait, so that none is missing or spare. */
const claim = (waiting: Set<string>, { level, x, z, children }: RegionalTileRecord): void => {
  for (let child = 0; child < 4; child += 1) {
    if (!(children & (1 << child))) continue;
    const key = regionalTileKey(level - 1, 2 * x + (child & 1), 2 * z + (child >> 1));
    if (!waiting.delete(key)) refuse(`${key} is missing`);
  }
  waiting.add(regionalTileKey(level, x, z));
};

function supportsFor({ x, z, level }: RegionalTileRecord, side: number, built: readonly Built[]) {
  if (level !== 0) return [];
  return built.filter(
    ([a, b, u, w]) => a < (x + 1) * side && b < (z + 1) * side && u > x * side && w > z * side,
  );
}

const checkTile = (
  named: ReadonlyMap<string, Uint8Array>,
  tile: RegionalTileRecord,
  bounds: RegionalHeader['bounds'],
  gate: ReturnType<typeof createWorldGate> | undefined,
  placements: Map<string, RegionalPlacement>,
): Built[] => {
  const pack = named.get(tile.pack.path)!;
  checkRegionalSections(tile, bounds);
  for (const [name, { offset, length, sha256 }] of Object.entries(tile.sections)) {
    const digest =
      length === pack.length ? tile.pack.sha256 : sha256Of(pack.subarray(offset, offset + length));
    if (digest !== sha256) refuse(`${tile.pack.path} has a broken ${name} section`);
  }
  const d = tile.voxels;
  const input = d && voxelInputOf(d, (path) => named.get(path)!);
  return gate?.(tile, pack, input, placements) ?? [];
};

// The generation is the digest of its index, so that no line changes under its name.
async function* indexLines(
  directory: string,
  index: readonly string[],
  { generation, indexParts }: Pick<RegionalPointer, 'generation' | 'indexParts'>,
) {
  const hash = createHash('sha256');
  const pieces = function* () {
    for (const [at, path] of index.entries()) {
      const piece = readPiece(directory, path, indexParts?.[at]);
      hash.update(piece);
      // Bound readline's queued strings even for an unpartitioned index.
      for (let start = 0; start < piece.length; start += 65536)
        yield piece.subarray(start, start + 65536);
    }
  };
  yield* createInterface({
    input: Readable.from(pieces(), { objectMode: false }),
    crlfDelay: Infinity,
  });
  if (hash.digest('hex') !== generation) refuse('the index is not the one its generation names');
}

async function* groundTasks(
  directory: string,
  lines: AsyncGenerator<string>,
  { tileBlocks: side, floorTick: floor }: RegionalHeader,
  built: readonly Built[],
  signal?: AbortSignal,
): AsyncGenerator<GroundTask> {
  await lines.next(); // The header passed the gate on the first read.
  for await (const line of lines) {
    const record = readRegionalLine(line);
    if ('end' in record) continue;
    await nextTurn(undefined, { signal });
    const { tile } = record;
    yield {
      kind: 'check-regional-ground',
      file: join(directory, tile.pack.path),
      tile,
      side,
      floor,
      built: supportsFor(tile, side, built),
    };
  }
}

function generationReader(directory: string) {
  let files = 0;
  let last: { path: string; bytes: Uint8Array } | undefined;
  const readFiles = (record: RegionalHeader | RegionalTileRecord) => {
    const named = new Map<string, Uint8Array>();
    for (const file of regionalRecordFiles(record)) {
      if ('pack' in record && last?.path === file.path) {
        named.set(file.path, last.bytes);
        continue;
      }
      const bytes = readChecked(directory, file);
      if ('pack' in record) last = { path: file.path, bytes };
      named.set(file.path, bytes);
      files += regionalPartPaths(file).length;
    }
    return named;
  };
  return { readFiles, count: () => files };
}

/**
 * Checks every file and tile; returns how many files the index names, itself included.
 * `checkGround` is null only for bytes that have passed the whole gate under the code that runs
 * now: every file, part and section is still read against its digest, and nothing is decoded.
 */
export const verifyGeneration = async (
  directory: string,
  pointer: Pick<RegionalPointer, 'generation' | 'indexParts'>,
  checkGround: CheckGround | null = checkGroundHere,
  signal?: AbortSignal,
  // Without a worker pool, check one sibling group at a time.
  batchSize = 4,
): Promise<number> => {
  const index = regionalPartPaths(regionalIndexFile(pointer));
  let header: RegionalHeader | null = null;
  let tiles = 0;
  const cursor = regionalContainerCursor();
  const { readFiles, count } = generationReader(directory);
  let ended = false;
  const waiting = new Set<string>();
  let gate: ReturnType<typeof createWorldGate> | undefined;
  const built: Built[] = [];
  const placements = new Map<string, RegionalPlacement>();
  for await (const line of indexLines(directory, index, pointer)) {
    if (ended) refuse('the index goes on after its end record');
    if (!header) {
      header = readRegionalHeader(line);
      const named = readFiles(header);
      if (checkGround) gate = createWorldGate(header, (path) => named.get(path)!);
      continue;
    }
    const record = readRegionalLine(line);
    if ('end' in record) {
      if (record.end.tiles !== tiles) refuse(`${tiles} of ${record.end.tiles} tiles are indexed`);
      ended = true;
      continue;
    }
    // All of it reads on this thread: a turn per tile lets a cancel arrive.
    await nextTurn(undefined, { signal });
    cursor.tile(record.tile);
    built.push(...checkTile(readFiles(record.tile), record.tile, header.bounds, gate, placements));
    claim(waiting, record.tile);
    tiles += 1;
  }
  cursor.finish();
  if (!header || !ended) return refuse('the index is cut off');
  const { rootLevel, roots } = header;
  const expected = roots.map(([x, z]) => regionalTileKey(rootLevel, x, z));
  if (waiting.size !== expected.length || !expected.every((key) => waiting.has(key))) {
    refuse('the tiles do not add up to the roots');
  }
  if (checkGround) {
    regionalSupportOrder(placements, header);
    // A later placement may support an earlier tile. Replay the authenticated index
    // after collecting supports instead of retaining every tile through both passes.
    const tasks = groundTasks(
      directory,
      indexLines(directory, index, pointer),
      header,
      built,
      signal,
    );
    await assertGrounds(tasks, checkGround, batchSize);
  }
  return count() + index.length;
};
