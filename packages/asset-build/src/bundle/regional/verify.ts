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
  REGIONAL_INDEX_FILE,
  REGIONAL_SECTION_ORDER,
  REGIONAL_SECTIONS,
  joinRegionalFile,
  readRegionalHeader,
  readRegionalLine,
  regionalHeaderFiles,
  regionalPartPaths,
  regionalTileKey,
} from '../../../../library/sdk/spec/regionalIndex';
import type {
  RegionalFileRef,
  RegionalHeader,
  RegionalPointer,
  RegionalTileRecord,
} from '../../../../library/sdk/spec/regionalIndex';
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

const checkTile = (
  directory: string,
  tile: RegionalTileRecord,
  { minTx, minTz, maxTx, maxTz }: RegionalHeader['bounds'],
  gate: ReturnType<typeof createWorldGate> | undefined,
): Built[] => {
  const pack = readChecked(directory, tile.pack);
  const order: readonly string[] = REGIONAL_SECTION_ORDER;
  let end = 0;
  let last = -1;
  for (const [name, { offset, length, sha256 }] of Object.entries(tile.sections)) {
    const place = order.indexOf(name);
    if (place <= last) refuse(`${tile.pack.path} has its ${name} section out of order`);
    last = place;
    if (offset !== end || sha256Of(pack.subarray(offset, offset + length)) !== sha256) {
      refuse(`${tile.pack.path} has a broken ${name} section`);
    }
    end = offset + length;
  }
  if (end !== pack.length) refuse(`${tile.pack.path} holds bytes that no section names`);
  const inside = tile.x >= minTx && tile.x < maxTx && tile.z >= minTz && tile.z < maxTz;
  const sections = REGIONAL_SECTIONS[tile.level === 0 && inside ? 'finest' : 'parent'];
  const needed: string[] = [...sections];
  if (tile.placements > 0) needed.push('placements');
  const missing = needed.find((name) => !tile.sections[name]);
  if (missing) refuse(`${tile.pack.path} lacks its ${missing} section`);
  return gate?.(tile, pack, tile.level === 0 && inside) ?? [];
};

/**
 * Checks every file and tile; returns how many files the index names, itself included.
 * `checkGround` is null only for bytes that have passed the whole gate under the code that runs
 * now: every file, part and section is still read against its digest, and nothing is decoded.
 */
export const verifyGeneration = async (
  directory: string,
  { generation, indexParts }: RegionalPointer,
  checkGround: CheckGround | null = checkGroundHere,
  signal?: AbortSignal,
): Promise<number> => {
  const index = regionalPartPaths({ path: REGIONAL_INDEX_FILE, parts: indexParts });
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
  let ended = false;
  const waiting = new Set<string>();
  let gate: ReturnType<typeof createWorldGate> | undefined;
  const grounds: Omit<GroundTask, 'built'>[] = [];
  const built: Built[] = [];
  for await (const line of lines) {
    if (ended) refuse('the index goes on after its end record');
    if (!header) {
      header = readRegionalHeader(line);
      const named = new Map<string, Uint8Array>();
      for (const file of regionalHeaderFiles(header)) {
        named.set(file.path, readChecked(directory, file));
        files += regionalPartPaths(file).length;
      }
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
    built.push(...checkTile(directory, record.tile, header.bounds, gate));
    claim(waiting, record.tile);
    const file = join(directory, record.tile.pack.path);
    const side = header.tileBlocks;
    grounds.push({ kind: 'check-regional-ground', file, tile: record.tile, side });
    tiles += 1;
    files += 1;
  }
  if (!header || !ended) return refuse('the index is cut off');
  if (hash.digest('hex') !== generation) refuse('the index is not the one its generation names');
  const { rootLevel, roots } = header;
  const expected = roots.map(([x, z]) => regionalTileKey(rootLevel, x, z));
  if (waiting.size !== expected.length || !expected.every((key) => waiting.has(key))) {
    refuse('the tiles do not add up to the roots');
  }
  if (checkGround) {
    const tasks = grounds.map((ground) => ({ ...ground, built }));
    assertGrounds(tasks, await checkGround(tasks));
  }
  return files;
};
