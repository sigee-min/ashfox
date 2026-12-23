/**
 * Publishes the files of a regional world (#3720) as one generation.
 *
 * Owner: asset-build/bundle/regional.
 * Guarantees:
 * - `current.json` names a generation that was complete and verified when it was named; a failure,
 *   a cancel or a crash leaves it as it was.
 * - A file equal to the one of the current generation is linked, not written again.
 * - One writer per root at a time; the caller holds the output lock. What an earlier run left
 *   half done is removed.
 * Not covered: a power loss. Only the pointer is flushed, so that it is never torn; the files it
 * names may be, their digests show it, and the next run writes them again.
 */
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { readFileSync, renameSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REGIONAL_INDEX_FILE } from '../../../../library/sdk/spec/regionalIndex';
import type { RegionalOutput } from '../../../../library/sdk/spec/regionalIndex';
import { verifyGeneration } from './verify';

const POINTER = 'current.json';
const GENERATIONS = 'generations';
const STAGING = '.staging-';

interface RegionalPublication {
  readonly generation: string;
  readonly directory: string;
  /** Files written for this generation, and files linked from the one before. */
  readonly written: number;
  readonly linked: number;
  readonly writtenBytes: number;
}

/** The generation `current.json` names, or null. */
export const currentOf = (root: string): string | null => {
  const pointer = join(root, POINTER);
  if (!existsSync(pointer)) return null;
  const { generation } = JSON.parse(readFileSync(pointer, 'utf8')) as {
    generation: string;
  };
  return generation;
};

const unchanged = (file: string, bytes: Uint8Array): boolean =>
  existsSync(file) && readFileSync(file).equals(bytes);

const stage = async (
  files: AsyncIterable<RegionalOutput>,
  staging: string,
  previous: string | null,
  signal: AbortSignal | undefined,
) => {
  const index = createHash('sha256');
  const tally = { written: 0, linked: 0, writtenBytes: 0 };
  for await (const output of files) {
    signal?.throwIfAborted();
    if (output.kind === 'index') {
      appendFileSync(join(staging, REGIONAL_INDEX_FILE), output.bytes);
      index.update(output.bytes);
      tally.writtenBytes += output.bytes.length;
      continue;
    }
    const target = join(staging, output.path);
    mkdirSync(dirname(target), { recursive: true });
    const old = previous && join(previous, output.path);
    if (old && unchanged(old, output.bytes)) {
      linkSync(old, target);
      tally.linked += 1;
    } else {
      writeFileSync(target, output.bytes);
      tally.written += 1;
      tally.writtenBytes += output.bytes.length;
    }
  }
  return { generation: index.digest('hex'), ...tally };
};

/** Makes the generation current and drops all but it and the one before. */
const point = (root: string, generation: string, before: string | null): void => {
  const next = join(root, `${POINTER}.next`);
  writeFileSync(next, `${JSON.stringify({ generation })}\n`, { flush: true });
  renameSync(next, join(root, POINTER));
  for (const name of readdirSync(join(root, GENERATIONS))) {
    if (name !== generation && name !== before) {
      rmSync(join(root, GENERATIONS, name), { recursive: true, force: true });
    }
  }
};

export const publishRegional = async (
  root: string,
  files: AsyncIterable<RegionalOutput>,
  signal?: AbortSignal,
): Promise<RegionalPublication> => {
  mkdirSync(join(root, GENERATIONS), { recursive: true });
  for (const name of readdirSync(root)) {
    if (name.startsWith(STAGING)) rmSync(join(root, name), { recursive: true, force: true });
  }
  const before = currentOf(root);
  const previous = before === null ? null : join(root, GENERATIONS, before);
  const staging = mkdtempSync(join(root, STAGING));
  try {
    const staged = await stage(files, staging, previous, signal);
    const named = await verifyGeneration(staging);
    if (named !== staged.written + staged.linked + 1) {
      throw new Error('Regional output refused: it holds files that its index does not name');
    }
    const directory = join(root, GENERATIONS, staged.generation);
    // A generation that exists under this name holds these bytes, unless it was damaged since.
    const intact =
      existsSync(directory) &&
      (await verifyGeneration(directory).then(
        () => true,
        () => false,
      ));
    if (!intact) {
      rmSync(directory, { recursive: true, force: true });
      renameSync(staging, directory);
    }
    signal?.throwIfAborted();
    point(root, staged.generation, before);
    return { directory, ...staged };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
};
