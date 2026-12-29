import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertPublicationBudget } from '../bundle/budget';
import {
  BuildFailure,
  type Artifact,
  type CompiledBundle,
  type Snapshot,
} from '../bundle/contract';
import { BUNDLE_CURRENT, BUNDLE_OUTPUT_OWNER } from '../bundle/receipt';
import { digest, json } from '../shared/digest';
import { acquireWriterLock, isWriterLockEntry } from './outputLock';
import { contained, noLinks, listFiles } from './paths';
import { assertSnapshot } from './snapshot';
import { assertNotAborted, resolveWorkerCount } from './workerPool';
import { verifyBundle, type VerifyBundleOptions } from './verify';

const outputMarker = (source?: string): string =>
  json({ ...BUNDLE_OUTPUT_OWNER, ...(source !== undefined ? { source } : {}) });
/** Claims an output directory for one source identity; another owner's directory is refused. */
const claimOutput = (directory: string, source: string | undefined): void => {
  const marker = outputMarker(source);
  const owner = path.join(directory, 'owner.json');
  const entries = fs.readdirSync(directory).filter((name) => !isWriterLockEntry(name));
  if (entries.length === 0) return fs.writeFileSync(owner, marker, { flag: 'wx' });
  noLinks(owner);
  const existing = fs.existsSync(owner) ? fs.readFileSync(owner, 'utf8') : undefined;
  if (existing === marker) return;
  if (existing === undefined) throw new BuildFailure('output.unowned', directory, 3);
  throw new BuildFailure(
    'output.collision',
    `${directory} belongs to another source than ${source ?? 'this workspace'}`,
    3,
    undefined,
    'Give each source a distinct asset id or output directory.',
  );
};
const releaseOutputs = (releases: (() => void)[]): unknown[] => {
  const errors: unknown[] = [];
  for (const release of releases.reverse()) {
    try {
      release();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
};

export const withOutputLocks = async <T>(
  snapshot: Snapshot,
  action: () => Promise<T>,
): Promise<T> => {
  const releases: (() => void)[] = [];
  let failure: { readonly error: unknown } | undefined;
  try {
    const directories = [
      snapshot.config.build.directory,
      ...snapshot.config.exports.map((e) => e.directory),
      ...(snapshot.config.packs ?? []).map((p) => p.directory),
    ].sort();
    for (const directory of directories) {
      const output = contained(snapshot.root, directory);
      releases.push(acquireWriterLock(output));
      claimOutput(output, snapshot.outputSource);
    }
    return await action();
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    const errors = releaseOutputs(releases);
    if (errors.length > 0) {
      if (failure) errors.unshift(failure.error);
      throw new AggregateError(errors, 'Output lock cleanup failed');
    }
  }
};
type OutputFile = {
  readonly path: string;
  readonly bytes: string | Uint8Array;
};

const write = async (directory: string, file: OutputFile): Promise<void> => {
  const target = contained(directory, file.path);
  noLinks(target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(target, file.bytes, { flag: 'wx', flush: true });
};

// Drain every open file before rollback can remove its staging directory.
const writeFiles = async (
  directory: string,
  files: readonly OutputFile[],
  jobs: number,
  signal?: AbortSignal,
) => {
  for (let i = 0; i < files.length; i += jobs) {
    assertNotAborted(signal);
    const batch = files.slice(i, i + jobs);
    const results = await Promise.allSettled(batch.map((file) => write(directory, file)));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
};

const publishMirrorAsset = async (
  snapshotRoot: string,
  bundleDirectory: string,
  jobs: number,
  bundleHash: string,
  asset: CompiledBundle['catalog']['assets'][number],
  signal?: AbortSignal,
) => {
  const directory = contained(snapshotRoot, asset.directory);
  noLinks(path.join(directory, 'bundles'));
  fs.mkdirSync(path.join(directory, 'bundles'), { recursive: true });
  const target = path.join(directory, 'bundles', bundleHash);
  const prefix = `assets/${asset.id}/`;
  if (!fs.existsSync(target)) {
    const pending = fs.mkdtempSync(path.join(directory, '.pending-'));
    try {
      await writeFiles(
        pending,
        asset.files.map((file) => ({
          path: file.path.slice(prefix.length),
          get bytes() {
            return fs.readFileSync(contained(bundleDirectory, file.path));
          },
        })),
        jobs,
        signal,
      );
      assertNotAborted(signal);
      fs.renameSync(pending, target);
    } finally {
      if (fs.existsSync(pending)) fs.rmSync(pending, { recursive: true });
    }
  }
  noLinks(target);
  const expected = asset.files.map((file) => file.path.slice(prefix.length)).sort();
  if (json(listFiles(target)) !== json(expected))
    throw new BuildFailure('output.integrity', target, 3);
  for (const file of asset.files) {
    const bytes = fs.readFileSync(contained(target, file.path.slice(prefix.length)));
    if (bytes.length !== file.byteLength || digest(bytes) !== file.sha256)
      throw new BuildFailure('output.integrity', file.path, 3);
  }
  return { id: asset.id, directory: target };
};

const writeCurrentPointer = async (
  output: string,
  bundleHash: string,
  signal?: AbortSignal,
): Promise<void> => {
  const pointer = path.join(output, `.current-${process.pid}.json`);
  try {
    await write(output, {
      path: path.basename(pointer),
      bytes: json({ ...BUNDLE_CURRENT, bundleHash }),
    });
    assertNotAborted(signal);
    noLinks(path.join(output, 'current.json'));
    fs.renameSync(pointer, path.join(output, 'current.json'));
  } finally {
    if (fs.existsSync(pointer)) fs.unlinkSync(pointer);
  }
};

/** Retain the previous SDK until the bundle pointer commits, restoring it on failure. */
const publishSdkAndCurrent = async (
  output: string,
  bundle: CompiledBundle,
  jobs: number,
  signal?: AbortSignal,
): Promise<readonly string[]> => {
  const files = bundle.sdk ?? [];
  const target = path.join(output, 'sdk');
  noLinks(target);
  const sdk = files.map((file) => contained(target, file.fileName));
  const staged = fs.mkdtempSync(path.join(output, '.pending-sdk-'));
  const retired = `${staged}.retired`;
  let previousRetired = false;
  let promoted = false;
  try {
    await writeFiles(
      staged,
      files.map((file) => ({ path: file.fileName, bytes: file.content })),
      jobs,
      signal,
    );
    assertNotAborted(signal);
    if (fs.existsSync(target)) {
      fs.renameSync(target, retired);
      previousRetired = true;
    }
    if (files.length > 0) {
      fs.renameSync(staged, target);
      promoted = true;
    }
    await writeCurrentPointer(output, bundle.bundleHash, signal);
  } catch (error) {
    try {
      if (promoted) fs.renameSync(target, staged);
      if (previousRetired) fs.renameSync(retired, target);
    } catch (rollbackError) {
      // Never discard the retired generation if restoration itself is prevented by the filesystem.
      throw new AggregateError([error, rollbackError], 'SDK publication rollback failed');
    }
    throw error;
  } finally {
    if (fs.existsSync(staged)) fs.rmSync(staged, { recursive: true });
  }
  if (previousRetired) fs.rmSync(retired, { recursive: true });
  return sdk;
};

/** Mirrors are immutable; only the build directory owns the publication pointer. */
export const publishBundle = async (
  snapshot: Snapshot,
  compile: (stageAudio: (file: Artifact) => Artifact) => Promise<CompiledBundle>,
  options?: VerifyBundleOptions & { signal?: AbortSignal },
) => {
  const signal = options?.signal;
  const output = contained(snapshot.root, snapshot.config.build.directory);
  noLinks(path.join(output, 'bundles'));
  fs.mkdirSync(path.join(output, 'bundles'), { recursive: true });
  const temp = fs.mkdtempSync(path.join(output, '.pending-'));
  try {
    const audio = fs.mkdtempSync(path.join(temp, '.audio-'));
    let index = 0;
    const bundle = await compile(({ path: name, bytes }) => {
      const target = path.join(audio, String(index++));
      fs.writeFileSync(target, bytes, { flag: 'wx' });
      return {
        path: name,
        get bytes() {
          return fs.readFileSync(target);
        },
      };
    });
    assertPublicationBudget(bundle.artifacts, snapshot.config.build.directory);
    const destination = path.join(output, 'bundles', bundle.bundleHash);
    const jobs = resolveWorkerCount(bundle.artifacts.length);
    await writeFiles(temp, bundle.artifacts, jobs, signal);
    fs.rmSync(audio, { recursive: true });
    await write(temp, { path: 'receipt.json', bytes: json(bundle.receipt) });
    assertNotAborted(signal);
    verifyBundle(temp, bundle.bundleHash, options);
    if (fs.existsSync(destination)) verifyBundle(destination, bundle.bundleHash, options);
    else fs.renameSync(temp, destination);
    const exports = [];
    for (const asset of bundle.catalog.assets)
      exports.push(
        await publishMirrorAsset(
          snapshot.root,
          destination,
          jobs,
          bundle.bundleHash,
          asset,
          signal,
        ),
      );
    assertSnapshot(snapshot);
    const sdk = await publishSdkAndCurrent(output, bundle, jobs, signal);
    return {
      warnings: bundle.warnings,
      requestKey: bundle.receipt.requestKey,
      bundleHash: bundle.bundleHash,
      bundlePath: destination,
      catalogPath: path.join(destination, 'catalog.json'),
      exports,
      ...(sdk.length > 0 ? { sdk } : {}),
    };
  } finally {
    if (fs.existsSync(temp)) fs.rmSync(temp, { recursive: true });
  }
};
