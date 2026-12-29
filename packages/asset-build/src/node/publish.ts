import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertPublicationBudget } from '../bundle/budget';
import { BuildFailure, type CompiledBundle, type Snapshot } from '../bundle/contract';
import { BUNDLE_CURRENT, BUNDLE_OUTPUT_OWNER } from '../bundle/receipt';
import { digest, json } from '../shared/digest';
import { acquireWriterLock, isWriterLockEntry } from './outputLock';
import { contained, noLinks, listFiles } from './paths';
import { assertSnapshot } from './snapshot';
import { type WorkerEventEmitter, resolveWorkerCount } from './workerPool';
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
const writeFiles = async (directory: string, files: readonly OutputFile[], jobs: number) => {
  for (let i = 0; i < files.length; i += jobs) {
    const batch = files.slice(i, i + jobs);
    const results = await Promise.allSettled(batch.map((file) => write(directory, file)));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
};

interface PendingWorld {
  readonly bundle: string;
  readonly mirror: string;
  readonly files: Set<string>;
  generation?: string;
}

const nameGenerations = (worlds: ReadonlyMap<string, PendingWorld>) => {
  const staged = new Set<string>();
  for (const [name, { bundle, mirror, files, generation }] of worlds) {
    if (!generation) throw new BuildFailure('output.integrity', name, 3);
    if (!files.size) continue;
    for (const root of [bundle, mirror]) {
      const target = contained(root, 'generations/' + generation);
      noLinks(target);
      fs.renameSync(path.join(root, 'generations/pending'), target);
    }
    for (const file of files)
      staged.add('assets/' + name + '/generations/' + generation + '/' + file);
  }
  return staged;
};

// Regional files arrive before the index digest names their generation. Write
// both independent copies under private names while the walk is still running.
// No directory is promoted until the gate, compiler and all writes succeed.
const stageWorlds = (snapshot: Snapshot, temp: string) => {
  const lanes = Array.from({ length: resolveWorkerCount(Infinity) }, () => Promise.resolve());
  const worlds = new Map<string, PendingWorld>();
  let failure: { error: unknown } | undefined;
  let next = 0;
  const stage: WorkerEventEmitter = (name, value) => {
    let world = worlds.get(name);
    if (!world) {
      const target = snapshot.config.exports.find((e) => e.name === name)!;
      const directory = contained(snapshot.root, target.directory);
      noLinks(directory);
      const bundle = contained(temp, 'assets/' + name);
      world = {
        bundle,
        mirror: fs.mkdtempSync(path.join(directory, '.pending-')),
        files: new Set(),
      };
      worlds.set(name, world);
    }
    if (typeof value === 'string') {
      world.generation = value;
      return;
    }
    world.files.add(value.path);
    for (const root of [world.bundle, world.mirror]) {
      const i = next++ % lanes.length;
      lanes[i] = lanes[i]!.then(async () => {
        if (!failure)
          await write(root, {
            path: 'generations/pending/' + value.path,
            bytes: value.bytes,
          });
      }).catch((error) => {
        failure ??= { error };
      });
    }
  };
  const finish = async () => {
    await Promise.all(lanes);
    if (failure) throw failure.error;
    return nameGenerations(worlds);
  };
  const close = async () => {
    await Promise.all(lanes);
    for (const { mirror } of worlds.values()) fs.rmSync(mirror, { recursive: true, force: true });
  };
  return { stage, finish, close, worlds };
};

const publishMirrorAsset = async (
  snapshotRoot: string,
  artifacts: ReadonlyMap<string, Uint8Array>,
  jobs: number,
  bundleHash: string,
  asset: CompiledBundle['catalog']['assets'][number],
  staged: ReadonlySet<string>,
  prepared?: string,
) => {
  const directory = contained(snapshotRoot, asset.directory);
  noLinks(path.join(directory, 'bundles'));
  fs.mkdirSync(path.join(directory, 'bundles'), { recursive: true });
  const target = path.join(directory, 'bundles', bundleHash);
  const prefix = `assets/${asset.id}/`;
  if (!fs.existsSync(target)) {
    const pending = prepared ?? fs.mkdtempSync(path.join(directory, '.pending-'));
    try {
      await writeFiles(
        pending,
        asset.files
          .filter((file) => !staged.has(file.path))
          .map((file) => ({
            path: file.path.slice(prefix.length),
            bytes: artifacts.get(file.path)!,
          })),
        jobs,
      );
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

const writeCurrentPointer = async (output: string, bundleHash: string): Promise<void> => {
  const pointer = path.join(output, `.current-${process.pid}.json`);
  try {
    await write(output, {
      path: path.basename(pointer),
      bytes: json({ ...BUNDLE_CURRENT, bundleHash }),
    });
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
    );
    if (fs.existsSync(target)) {
      fs.renameSync(target, retired);
      previousRetired = true;
    }
    if (files.length > 0) {
      fs.renameSync(staged, target);
      promoted = true;
    }
    await writeCurrentPointer(output, bundle.bundleHash);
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
  compile: (stage: WorkerEventEmitter) => Promise<CompiledBundle>,
  options?: VerifyBundleOptions,
) => {
  const output = contained(snapshot.root, snapshot.config.build.directory);
  noLinks(path.join(output, 'bundles'));
  fs.mkdirSync(path.join(output, 'bundles'), { recursive: true });
  const temp = fs.mkdtempSync(path.join(output, '.pending-'));
  const pending = stageWorlds(snapshot, temp);
  try {
    const bundle = await compile(pending.stage);
    assertPublicationBudget(bundle.artifacts, snapshot.config.build.directory);
    const destination = path.join(output, 'bundles', bundle.bundleHash);
    const staged = await pending.finish();
    const jobs = resolveWorkerCount(bundle.artifacts.length);
    const remaining = new Set(staged);
    await writeFiles(
      temp,
      bundle.artifacts.filter((file) => !remaining.delete(file.path)),
      jobs,
    );
    await write(temp, { path: 'receipt.json', bytes: json(bundle.receipt) });
    verifyBundle(temp, bundle.bundleHash, options);
    if (fs.existsSync(destination)) verifyBundle(destination, bundle.bundleHash, options);
    else fs.renameSync(temp, destination);
    const artifacts = new Map(bundle.artifacts.map((file) => [file.path, file.bytes]));
    const exports = [];
    for (const asset of bundle.catalog.assets)
      exports.push(
        await publishMirrorAsset(
          snapshot.root,
          artifacts,
          jobs,
          bundle.bundleHash,
          asset,
          staged,
          pending.worlds.get(asset.id)?.mirror,
        ),
      );
    assertSnapshot(snapshot);
    const sdk = await publishSdkAndCurrent(output, bundle, jobs);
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
    await pending.close();
    if (fs.existsSync(temp)) fs.rmSync(temp, { recursive: true });
  }
};
