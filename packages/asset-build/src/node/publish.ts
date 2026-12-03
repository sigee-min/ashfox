import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildFailure, type CompiledBundle, type Snapshot } from '../bundle/contract';
import { digest, json } from '../shared/digest';
import { acquireWriterLock } from './outputLock';
import { contained, noLinks, listFiles } from './paths';
import { assertSnapshot } from './snapshot';
import { verifyBundle } from './verify';

const outputMarker = (source?: string): string =>
  json({ format: 'ashfox-output', version: 1, ...(source !== undefined ? { source } : {}) });
const LEGACY_MARKER = outputMarker();
/** Claims an output directory for one source identity; another owner's directory is refused. */
const claimOutput = (directory: string, source: string | undefined): void => {
  const marker = outputMarker(source);
  const owner = path.join(directory, 'owner.json');
  const entries = fs.readdirSync(directory).filter((name) => name !== '.writer');
  if (entries.length === 0) return fs.writeFileSync(owner, marker, { flag: 'wx' });
  noLinks(owner);
  const existing = fs.existsSync(owner) ? fs.readFileSync(owner, 'utf8') : undefined;
  if (existing === marker) return;
  // Outputs written before ownership carried a source identity are adopted once.
  if (existing === LEGACY_MARKER && source !== undefined) return fs.writeFileSync(owner, marker);
  if (existing === undefined || existing === LEGACY_MARKER)
    throw new BuildFailure('output.unowned', directory, 3);
  throw new BuildFailure(
    'output.collision',
    `${directory} belongs to another source than ${source ?? 'this workspace'}`,
    3,
    undefined,
    'Give each source a distinct asset id or output directory.',
  );
};
const lockOutput = (directory: string, source: string | undefined): (() => void) => {
  const lock = acquireWriterLock(directory);
  try {
    claimOutput(directory, source);
    return () => fs.rmSync(lock, { recursive: true });
  } catch (error) {
    fs.rmSync(lock, { recursive: true });
    throw error;
  }
};
export const withOutputLocks = async <T>(
  snapshot: Snapshot,
  action: () => Promise<T>,
): Promise<T> => {
  const releases: (() => void)[] = [];
  try {
    const directories = [
      snapshot.config.build.directory,
      ...snapshot.config.exports.map((e) => e.directory),
      ...(snapshot.config.packs ?? []).map((p) => p.directory),
    ].sort();
    for (const directory of directories)
      releases.push(lockOutput(contained(snapshot.root, directory), snapshot.outputSource));
    return await action();
  } finally {
    for (const release of releases.reverse()) release();
  }
};
const write = (directory: string, relative: string, bytes: string | Uint8Array): void => {
  const target = contained(directory, relative);
  noLinks(target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const fd = fs.openSync(target, 'wx');
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};
const publishMirrorAsset = (
  snapshotRoot: string,
  destination: string,
  bundleHash: string,
  asset: CompiledBundle['catalog']['assets'][number],
) => {
  const directory = contained(snapshotRoot, asset.directory);
  noLinks(path.join(directory, 'bundles'));
  fs.mkdirSync(path.join(directory, 'bundles'), { recursive: true });
  const target = path.join(directory, 'bundles', bundleHash);
  const pending = fs.mkdtempSync(path.join(directory, '.pending-'));
  const prefix = `assets/${asset.id}/`;
  try {
    for (const file of asset.files)
      write(
        pending,
        file.path.slice(prefix.length),
        fs.readFileSync(contained(destination, file.path)),
      );
    if (!fs.existsSync(target)) fs.renameSync(pending, target);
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
  } finally {
    if (fs.existsSync(pending)) fs.rmSync(pending, { recursive: true });
  }
};

const writeCurrentPointer = (output: string, bundleHash: string): void => {
  const pointer = path.join(output, `.current-${process.pid}.json`);
  try {
    write(
      output,
      path.basename(pointer),
      json({ format: 'ashfox-current', version: 1, bundleHash }),
    );
    noLinks(path.join(output, 'current.json'));
    fs.renameSync(pointer, path.join(output, 'current.json'));
  } finally {
    if (fs.existsSync(pointer)) fs.unlinkSync(pointer);
  }
};

/**
 * Replaces `<output>/<name>` with exactly `files` (removing it when empty) via a staged
 * directory swap, so a stale target from an earlier build never survives a publish.
 */
const replaceGeneratedDirectory = (
  output: string,
  name: 'bindings' | 'sdk',
  files: readonly { readonly fileName: string; readonly content: string }[] | undefined,
): readonly string[] => {
  const target = path.join(output, name);
  noLinks(target);
  const staged = fs.mkdtempSync(path.join(output, `.pending-${name}-`));
  const retired = `${staged}.retired`;
  try {
    for (const file of files ?? []) write(staged, file.fileName, file.content);
    if (fs.existsSync(target)) fs.renameSync(target, retired);
    if ((files ?? []).length > 0) fs.renameSync(staged, target);
  } finally {
    for (const leftover of [staged, retired])
      if (fs.existsSync(leftover)) fs.rmSync(leftover, { recursive: true });
  }
  return (files ?? []).map((file) => contained(target, file.fileName));
};

/** Mirrors are immutable; only the build directory owns the publication pointer. */
export const publishBundle = (snapshot: Snapshot, bundle: CompiledBundle) => {
  const output = contained(snapshot.root, snapshot.config.build.directory);
  noLinks(path.join(output, 'bundles'));
  fs.mkdirSync(path.join(output, 'bundles'), { recursive: true });
  const destination = path.join(output, 'bundles', bundle.bundleHash);
  const temp = fs.mkdtempSync(path.join(output, '.pending-'));
  try {
    for (const file of bundle.artifacts) write(temp, file.path, file.bytes);
    write(temp, 'receipt.json', json(bundle.receipt));
    verifyBundle(temp, bundle.bundleHash);
    if (fs.existsSync(destination)) verifyBundle(destination, bundle.bundleHash);
    else fs.renameSync(temp, destination);
    const exports = bundle.catalog.assets.map((asset) =>
      publishMirrorAsset(snapshot.root, destination, bundle.bundleHash, asset),
    );
    assertSnapshot(snapshot);
    const bindings = replaceGeneratedDirectory(output, 'bindings', bundle.bindings);
    const sdk = replaceGeneratedDirectory(output, 'sdk', bundle.sdk);
    writeCurrentPointer(output, bundle.bundleHash);
    return {
      requestKey: bundle.receipt.requestKey,
      bundleHash: bundle.bundleHash,
      bundlePath: destination,
      catalogPath: path.join(destination, 'catalog.json'),
      exports,
      ...(bindings.length > 0 ? { bindings } : {}),
      ...(sdk.length > 0 ? { sdk } : {}),
    };
  } finally {
    if (fs.existsSync(temp)) fs.rmSync(temp, { recursive: true });
  }
};
