/**
 * Publishes the files of a regional world (#3720) as one generation.
 *
 * Owner: asset-build/bundle/regional.
 * Guarantees:
 * - `current.json` names a generation that was complete and verified when it was named; a failure,
 *   a cancel or a crash leaves it as it was.
 * - A file equal to the one of the current generation is linked, not written again.
 * - An index over `WORLD_PART_MAX_BYTES` lies in parts and `current.json` holds their digests; the
 *   writer cuts every other file itself.
 * - One writer per root at a time; the caller holds the output lock. What an earlier run left
 *   half done is removed.
 * Not covered: a power loss. Only the pointer is flushed, so that it is never torn; the files it
 * names may be, their digests show it, and the next run writes them again.
 * The index is held whole once to compute its page table and optional parts.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync } from 'node:fs';
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writevSync } from 'node:fs';
import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type RegionalIndexPage,
  type RegionalHeader,
  REGIONAL_INDEX_FILE,
  splitRegionalFile,
} from '../../../../library/sdk/spec/regionalIndex';
import type { RegionalOutput, RegionalPointer } from '../../../../library/sdk/spec/regionalIndex';
import type { CheckGround } from './gate';
import { assertBundleFileCount, assertBundleFileSize } from '../budget';
import { verifyGeneration } from './verify';

const POINTER = 'current.json';
const GENERATIONS = 'generations';
const STAGING = '.staging-';

interface PublishOptions {
  readonly signal?: AbortSignal;
  /** As the writer of the files takes it. */
  readonly partBytes?: number;
  /** Runs the geometry checks, on a pool where the caller has one. */
  readonly checkGround?: CheckGround;
  readonly jobs?: number;
}

interface RegionalPublication {
  readonly generation: string;
  readonly directory: string;
  /** Files written for this generation, and files linked from the one before. */
  readonly written: number;
  readonly linked: number;
  readonly writtenBytes: number;
}

/** What `current.json` says, or null. */
export const currentOf = (root: string): RegionalPointer | null => {
  const pointer = join(root, POINTER);
  return existsSync(pointer)
    ? (JSON.parse(readFileSync(pointer, 'utf8')) as RegionalPointer)
    : null;
};

const unchanged = (file: string, pieces: readonly Uint8Array[], total: number): boolean => {
  if (!existsSync(file)) return false;
  const old = readFileSync(file);
  if (old.length !== total) return false;
  let off = 0;
  for (const piece of pieces) {
    if (!old.subarray(off, off + piece.length).equals(piece)) return false;
    off += piece.length;
  }
  return true;
};

const writePieces = (target: string, pieces: readonly Uint8Array[]): void => {
  const fd = openSync(target, 'w');
  try {
    let i = 0;
    let off = 0;
    while (i < pieces.length) {
      if (!pieces[i]!.length) {
        i += 1;
        continue;
      }
      const slice = off ? [pieces[i]!.subarray(off), ...pieces.slice(i + 1)] : pieces.slice(i);
      const n = writevSync(fd, slice);
      if (n <= 0) throw new Error('Short write while staging regional output');
      let left = n;
      while (i < pieces.length && left >= pieces[i]!.length - off) {
        left -= pieces[i]!.length - off;
        i += 1;
        off = 0;
      }
      off += left;
    }
  } finally {
    closeSync(fd);
  }
};

type Envelope = [number, number, number, number];

const extend = (bounds: Envelope | undefined, x: number, z: number): Envelope => {
  const [a, b, c, d] = bounds ?? [x, z, x, z];
  return [Math.min(a, x), Math.min(b, z), Math.max(c, x), Math.max(d, z)];
};

const flightBounds = ({ tileBlocks, flights }: RegionalHeader, first: number, end: number) => {
  let bounds: Envelope | undefined;
  for (const { home, radius, reach } of flights.slice(first, end)) {
    for (const r of [radius + reach, -radius - reach]) {
      bounds = extend(
        bounds,
        Math.floor((home.x + r) / tileBlocks),
        Math.floor((home.z + r) / tileBlocks),
      );
    }
  }
  return bounds;
};

// Keep the JSONL byte stream canonical. Each page ends on a complete record, so
// even a seek into a multipart file never has to scan for a UTF-8 boundary.
const indexPages = (bytes: Buffer) => {
  const pages: RegionalIndexPage[] = [];
  const target = 64 * 1024;
  let offset = 0;
  const cut = (to: number, fields: Omit<RegionalIndexPage, 'offset' | 'length' | 'sha256'>) => {
    const sha256 =
      'sha256:' + createHash('sha256').update(bytes.subarray(offset, to)).digest('hex');
    pages.push({ ...fields, offset, length: to - offset, sha256 });
    offset = to;
  };
  const newline = bytes.indexOf(10);
  const header: RegionalHeader = JSON.parse(bytes.toString('utf8', 0, newline));
  const fields = (['roots', 'archetypes', 'propPages', 'flights'] as const).filter(
    (key) => key in header,
  );
  cut(bytes.indexOf(',"roots":'), { kind: 'metadata' });
  for (const kind of fields) {
    const rows = header[kind]!;
    const catalog = (to: number, first: number, end: number) => {
      cut(to, {
        kind,
        first,
        end,
        leaves: kind === 'flights' ? flightBounds(header, first, end) : undefined,
      });
    };
    let pos = offset + Buffer.byteLength(',"' + kind + '":[');
    let first = 0;
    for (const [i, row] of rows.entries()) {
      if (pos - offset >= target) {
        catalog(pos, first, i);
        first = i;
      }
      pos += Number(i > 0) + Buffer.byteLength(JSON.stringify(row));
    }
    catalog(pos + (kind === 'flights' ? 3 : 1), first, rows.length);
  }
  if (offset !== newline + 1) throw new Error('Regional header is not in publication order');
  let leaves: Envelope | undefined;
  for (let start = offset; start < bytes.length;) {
    const end = bytes.indexOf(10, start);
    if (end < 0) throw new Error('Incomplete regional index line');
    const { level, x, z } = JSON.parse(bytes.toString('utf8', start, end));
    const { minTx, minTz, maxTx, maxTz } = header.bounds;
    if (level === 0 && x >= minTx && x < maxTx && z >= minTz && z < maxTz) {
      leaves = extend(leaves, x, z);
    }
    start = end + 1;
    // End a leaf group with its 4 by 4 subtree. Coarse records and the
    // bare horizon can still fill a page without widening the authored envelope.
    if ((leaves && level === 2) || start - offset >= target || start === bytes.length) {
      cut(start, { kind: 'tiles', leaves });
      leaves = undefined;
    }
  }
  return pages;
};

const stage = async (
  files: AsyncIterable<RegionalOutput> | Iterable<RegionalOutput>,
  staging: string,
  previous: string | null,
  { signal, partBytes }: PublishOptions,
) => {
  const index = createHash('sha256');
  const tally = { written: 0, linked: 0, writtenBytes: 0 };
  const place = (path: string, pieces: readonly Uint8Array[]): void => {
    const total = pieces.reduce((sum, piece) => sum + piece.length, 0);
    assertBundleFileCount(tally.written + tally.linked + 2, 'regional generation');
    assertBundleFileSize(total, path);
    const target = join(staging, path);
    mkdirSync(dirname(target), { recursive: true });
    const old = previous && join(previous, path);
    if (old && unchanged(old, pieces, total)) {
      linkSync(old, target);
      tally.linked += 1;
    } else {
      writePieces(target, pieces);
      tally.written += 1;
      tally.writtenBytes += total;
    }
  };
  let indexBytes = 0;
  const whole = join(staging, REGIONAL_INDEX_FILE);
  for await (const output of files) {
    signal?.throwIfAborted();
    if (output.kind === 'index') {
      indexBytes += output.bytes.length;
      assertBundleFileSize(indexBytes, REGIONAL_INDEX_FILE);
      appendFileSync(whole, output.bytes);
      index.update(output.bytes);
      tally.writtenBytes += output.bytes.length;
      continue;
    }
    place(output.path, output.pieces);
  }
  const generation = index.digest('hex');
  const bytes = readFileSync(whole);
  const pages = indexPages(bytes);
  const pieces = splitRegionalFile(REGIONAL_INDEX_FILE, bytes, partBytes);
  if (pieces.length === 1) return { pointer: { generation, pages }, indexFiles: 1, ...tally };
  rmSync(whole);
  tally.writtenBytes -= pieces.reduce((sum, piece) => sum + piece.bytes.length, 0);
  for (const { path, bytes } of pieces) place(path, [bytes]);
  const indexParts = pieces.map(
    ({ bytes }) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  );
  return {
    pointer: {
      generation,
      pages,
      indexParts,
      partBytes: pieces[0]!.bytes.length,
    },
    indexFiles: 0,
    ...tally,
  };
};

/** Makes the generation current and drops all but it and the one before. */
const point = (root: string, pointer: RegionalPointer, before: string | null): void => {
  const next = join(root, `${POINTER}.next`);
  writeFileSync(next, `${JSON.stringify(pointer)}\n`, { flush: true });
  renameSync(next, join(root, POINTER));
  for (const name of readdirSync(join(root, GENERATIONS))) {
    if (name !== pointer.generation && name !== before) {
      rmSync(join(root, GENERATIONS, name), { recursive: true, force: true });
    }
  }
};

export const publishRegional = async (
  root: string,
  files: AsyncIterable<RegionalOutput>,
  options: PublishOptions = {},
): Promise<RegionalPublication> => {
  mkdirSync(join(root, GENERATIONS), { recursive: true });
  for (const name of readdirSync(root)) {
    if (name.startsWith(STAGING)) rmSync(join(root, name), { recursive: true, force: true });
  }
  const before = currentOf(root)?.generation ?? null;
  const previous = before === null ? null : join(root, GENERATIONS, before);
  const staging = mkdtempSync(join(root, STAGING));
  try {
    const { pointer, indexFiles, ...tally } = await stage(files, staging, previous, options);
    assertBundleFileCount(tally.written + tally.linked + indexFiles + 1, 'regional generation');
    const { generation } = pointer;
    const named = await verifyGeneration(
      staging,
      pointer,
      options.checkGround,
      options.signal,
      options.jobs,
    );
    if (named !== tally.written + tally.linked + indexFiles) {
      throw new Error('Regional output refused: it holds files that its index does not name');
    }
    const directory = join(root, GENERATIONS, generation);
    // Staging just passed the geometry gate. The same index digest binds every file and
    // section, so recheck the existing bytes for damage without decoding those meshes again.
    const intact =
      existsSync(directory) &&
      (await verifyGeneration(directory, pointer, null).then(
        () => true,
        () => false,
      ));
    if (!intact) {
      rmSync(directory, { recursive: true, force: true });
      renameSync(staging, directory);
    }
    options.signal?.throwIfAborted();
    point(root, pointer, before);
    return { directory, generation, ...tally };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
};
