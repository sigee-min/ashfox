/**
 * Reads a generation against its own index, and runs the world gate on what it reads before it may
 * be published. It holds one line at a time and the tiles that still wait for their parent.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  regionalIndexFile,
  checkRegionalSections,
  checkRegionalSupport,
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

function supportsFor(
  { tile: { x, z, level }, side }: Omit<GroundTask, 'built'>,
  built: readonly Built[],
) {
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
  const range = tile.sections.placements;
  if (gate && range) {
    const rows = JSON.parse(
      new TextDecoder().decode(pack.subarray(range.offset, range.offset + range.length)),
    ) as RegionalPlacement[];
    if (!Array.isArray(rows) || rows.length !== tile.placements) refuse('invalid placement list');
    for (const row of rows) {
      checkRegionalSupport(row.support);
      if (!tile.level) {
        if (placements.has(row.id)) refuse('duplicate placement ' + row.id);
        placements.set(row.id, row);
      } else if (JSON.stringify(placements.get(row.id)) !== JSON.stringify(row))
        refuse('inconsistent placement ' + row.id);
    }
  }
  const d = tile.voxels;
  const input = d && voxelInputOf(d, (path) => named.get(path)!);
  return gate?.(tile, pack, input) ?? [];
};

/**
 * Checks every file and tile; returns how many files the index names, itself included.
 * `checkGround` is null only for bytes that have passed the whole gate under the code that runs
 * now: every file, part and section is still read against its digest, and nothing is decoded.
 */
export const verifyGeneration = async (
  directory: string,
  { generation, indexParts }: Pick<RegionalPointer, 'generation' | 'indexParts'>,
  checkGround: CheckGround | null = checkGroundHere,
  signal?: AbortSignal,
): Promise<number> => {
  const index = regionalPartPaths(regionalIndexFile({ generation, indexParts }));
  // The generation is the digest of its index, so that no line changes under its name.
  const hash = createHash('sha256');
  const pieces = function* () {
    for (const [at, path] of index.entries()) {
      const piece = readPiece(directory, path, indexParts?.[at]);
      hash.update(piece);
      yield piece;
    }
  };
  const lines = createInterface({
    input: Readable.from(pieces(), { objectMode: false }),
    crlfDelay: Infinity,
  });
  let header: RegionalHeader | null = null;
  let tiles = 0;
  let files = index.length;
  const readFiles = (record: RegionalHeader | RegionalTileRecord) => {
    const named = new Map<string, Uint8Array>();
    for (const file of regionalRecordFiles(record)) {
      named.set(file.path, readChecked(directory, file));
      files += regionalPartPaths(file).length;
    }
    return named;
  };
  let ended = false;
  const waiting = new Set<string>();
  let gate: ReturnType<typeof createWorldGate> | undefined;
  const grounds: Omit<GroundTask, 'built'>[] = [];
  const built: Built[] = [];
  const placements = new Map<string, RegionalPlacement>();
  for await (const line of lines) {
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
    built.push(...checkTile(readFiles(record.tile), record.tile, header.bounds, gate, placements));
    claim(waiting, record.tile);
    const file = join(directory, record.tile.pack.path);
    const side = header.tileBlocks;
    grounds.push({
      kind: 'check-regional-ground',
      file,
      tile: record.tile,
      side,
      floor: header.floorTick,
    });
    tiles += 1;
  }
  if (!header || !ended) return refuse('the index is cut off');
  if (hash.digest('hex') !== generation) refuse('the index is not the one its generation names');
  const { rootLevel, roots } = header;
  const expected = roots.map(([x, z]) => regionalTileKey(rootLevel, x, z));
  if (waiting.size !== expected.length || !expected.every((key) => waiting.has(key))) {
    refuse('the tiles do not add up to the roots');
  }
  if (checkGround) {
    verifySupports(placements, header);
    const tasks = grounds.map((ground) => ({ ...ground, built: supportsFor(ground, built) }));
    assertGrounds(tasks, await checkGround(tasks));
  }
  return files;
};

function verifySupports(
  placements: ReadonlyMap<string, RegionalPlacement>,
  header: RegionalHeader,
) {
  for (const { id, support } of placements.values()) {
    if (support.mode !== 'contact') continue;
    for (const [owner, x, y, z] of support.cells) {
      if (!owner) {
        const { minTx, maxTx, minTz, maxTz } = header.bounds;
        const tx = Math.floor(x / header.tileBlocks),
          tz = Math.floor(z / header.tileBlocks);
        if (
          tx < minTx ||
          tz < minTz ||
          tx >= maxTx ||
          tz >= maxTz ||
          y < Math.floor(header.floorTick / 2) ||
          y > 16383
        )
          refuse('invalid terrain contact for ' + id);
        continue;
      }
      const site = placements.get(owner);
      const size = site && header.archetypes[site.archetype]?.voxels?.size;
      if (
        !size ||
        owner === id ||
        Math.min(x, y, z) < 0 ||
        x >= size[0] ||
        y >= size[1] ||
        z >= size[2]
      )
        refuse('unknown support for ' + id);
    }
  }
}
