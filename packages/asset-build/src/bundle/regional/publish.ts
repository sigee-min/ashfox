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
 */
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { readFileSync, renameSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type RegionalEdits,
  REGIONAL_INDEX_FILE,
  splitRegionalFile,
} from '../../../../library/sdk/spec/regionalIndex';
import type { RegionalOutput, RegionalPointer } from '../../../../library/sdk/spec/regionalIndex';
import type { CheckGround } from './gate';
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

const unchanged = (file: string, bytes: Uint8Array): boolean =>
  existsSync(file) && readFileSync(file).equals(bytes);

const stage = async (
  files: AsyncIterable<RegionalOutput> | Iterable<RegionalOutput>,
  staging: string,
  previous: string | null,
  { signal, partBytes }: PublishOptions,
) => {
  const index = createHash('sha256');
  const tally = { written: 0, linked: 0, writtenBytes: 0 };
  const place = (path: string, bytes: Uint8Array): void => {
    const target = join(staging, path);
    mkdirSync(dirname(target), { recursive: true });
    const old = previous && join(previous, path);
    if (old && unchanged(old, bytes)) {
      linkSync(old, target);
      tally.linked += 1;
    } else {
      writeFileSync(target, bytes);
      tally.written += 1;
      tally.writtenBytes += bytes.length;
    }
  };
  const whole = join(staging, REGIONAL_INDEX_FILE);
  for await (const output of files) {
    signal?.throwIfAborted();
    if (output.kind === 'index') {
      appendFileSync(whole, output.bytes);
      index.update(output.bytes);
      tally.writtenBytes += output.bytes.length;
      continue;
    }
    place(output.path, output.bytes);
  }
  const generation = index.digest('hex');
  const pieces = splitRegionalFile(REGIONAL_INDEX_FILE, readFileSync(whole), partBytes);
  if (pieces.length === 1) return { pointer: { generation }, indexFiles: 1, ...tally };
  rmSync(whole);
  tally.writtenBytes -= pieces.reduce((sum, piece) => sum + piece.bytes.length, 0);
  for (const { path, bytes } of pieces) place(path, bytes);
  const indexParts = pieces.map(
    ({ bytes }) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  );
  return { pointer: { generation, indexParts }, indexFiles: 0, ...tally };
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
  files:
    | AsyncIterable<RegionalOutput>
    | { readonly edits: RegionalEdits; readonly sourceRevision: string },
  options: PublishOptions = {},
): Promise<RegionalPublication> => {
  mkdirSync(join(root, GENERATIONS), { recursive: true });
  for (const name of readdirSync(root)) {
    if (name.startsWith(STAGING)) rmSync(join(root, name), { recursive: true, force: true });
  }
  const before = currentOf(root)?.generation ?? null;
  const previous = before === null ? null : join(root, GENERATIONS, before);
  const revision = 'edits' in files ? files.edits.revision : undefined;
  let outputs: AsyncIterable<RegionalOutput> | Iterable<RegionalOutput>;
  if ('edits' in files) {
    const { edits, sourceRevision } = files;
    if (!previous || before !== edits.revision.baseDigest)
      throw new Error('Stale regional edit base');
    outputs = edits.fold(sourceRevision, (path) => readFileSync(join(previous, path)));
  } else outputs = files;
  const staging = mkdtempSync(join(root, STAGING));
  try {
    const { pointer, indexFiles, ...tally } = await stage(outputs, staging, previous, options);
    const { generation } = pointer;
    const named = await verifyGeneration(staging, pointer, options.checkGround);
    if (named !== tally.written + tally.linked + indexFiles) {
      throw new Error('Regional output refused: it holds files that its index does not name');
    }
    const directory = join(root, GENERATIONS, generation);
    // A generation that exists under this name holds these bytes, unless it was damaged since.
    const intact =
      existsSync(directory) &&
      (await verifyGeneration(directory, pointer, options.checkGround).then(
        () => true,
        () => false,
      ));
    if ('edits' in files && files.edits.revision !== revision)
      throw new Error('Stale regional edit revision');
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
