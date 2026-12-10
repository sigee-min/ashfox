import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  loadBundledStdLibrary,
  narrowSnapshotToEntries,
  readSingleSnapshot,
  readSnapshot,
  readStandalone,
  checkSnapshot,
  compileWorldBundleParallel,
  prepareWorldSnapshot,
  type Snapshot,
} from '@ashfox/asset-build';
import {
  buildWorldViewGltfBundle,
  openAssetProject,
  selectVisibleWorldChunks,
  SourceFailureError,
  workspaceFailures,
  encodeCanonicalPng,
  evaluateSpriteQuality,
  inspectNativeSource,
  isVirtualLibrarySpecifier,
  joinPackagePath,
  mergeVirtualLibraryFiles,
} from '@ashfox/engine-core';
import type { Prepared, PrepareOptions, SourceInput, WorldViewPrepared } from './contract';
import { traceRender } from './trace';
import { buildPreviewView, resolveWorldViewCamera } from './worldView';

const resolveInputFile = (file: string): string => {
  const requested = path.resolve(file);
  return path.join(fs.realpathSync(path.dirname(requested)), path.basename(requested));
};

const isSafeMemoryPath = (value: string): boolean =>
  Boolean(value) &&
  value.endsWith('.ashfox') &&
  !value.startsWith('/') &&
  !value.includes('..') &&
  !value.includes('\\');

const traceMemoryStandalone = (
  memory: Readonly<Record<string, string>>,
  entryName: string,
): { readonly snapshot: Snapshot; readonly visited: ReadonlySet<string> } => {
  const root = path.resolve('/ashfox-memory', 'assets');
  const visited = new Set<string>();
  const snapshot = readStandalone(path.join(root, entryName), (file, limit) => {
    const relative = path.relative(root, file).split(path.sep).join('/');
    const source = memory[relative];
    if (typeof source !== 'string' || Buffer.byteLength(source) > limit) {
      throw new BuildFailure(
        'observe.source',
        'Missing or oversized memory source: ' + relative,
        2,
      );
    }
    visited.add(relative);
    return source;
  });
  return { snapshot, visited };
};

/** Returns only the memory dependency files reachable from `entryKey` (excluding `entryKey`). */
export const collectMemoryDependencies = (
  files: Readonly<Record<string, string>>,
  entryKey: string,
): Readonly<Record<string, string>> => {
  if (!isSafeMemoryPath(entryKey)) {
    throw new BuildFailure('observe.path', entryKey, 2);
  }
  const { visited } = traceMemoryStandalone(files, entryKey);
  const deps: Record<string, string> = {};
  for (const key of visited) {
    if (key !== entryKey && Object.prototype.hasOwnProperty.call(files, key)) {
      deps[key] = files[key]!;
    }
  }
  return deps;
};

const addEquipmentMemoryReachable = (
  memory: Readonly<Record<string, string>>,
  files: Readonly<Record<string, string>>,
  equipment: Readonly<Record<string, string>> | undefined,
  reachable: Set<string>,
): void => {
  for (const target of Object.values(equipment ?? {})) {
    const memKey = target.replace(/^\.\//, '');
    if (!Object.prototype.hasOwnProperty.call(files, memKey)) continue;
    if (!isSafeMemoryPath(memKey)) throw new BuildFailure('observe.path', memKey, 2);
    for (const key of traceMemoryStandalone(memory, memKey).visited) reachable.add(key);
  }
};

const sealMemorySnapshot = (input: SourceInput): Snapshot => {
  const name = input.name ?? 'main.ashfox';
  if (!isSafeMemoryPath(name)) {
    throw new BuildFailure('observe.name', 'name must be a relative path ending in .ashfox', 2);
  }
  const files = input.files ?? {};
  if (Object.prototype.hasOwnProperty.call(files, name))
    throw new BuildFailure('observe.source', 'Entry is duplicated in files', 2);
  for (const key of Object.keys(files))
    if (key.includes('..') || key.includes('\\') || path.isAbsolute(key))
      throw new BuildFailure('observe.path', key, 2);
  const memory = { ...files, [name]: input.source! };
  const { snapshot, visited } = traceMemoryStandalone(memory, name);
  const reachable = new Set(visited);
  addEquipmentMemoryReachable(memory, files, input.equipment, reachable);
  if (reachable.size !== Object.keys(memory).length) {
    throw new BuildFailure('observe.source', 'Memory sources must all be reachable', 2);
  }
  return snapshot;
};

/** Workspace-relative POSIX path of a resolved source file. */
export const workspaceRelativePath = (snapshot: Snapshot, resolvedFile: string): string => {
  const realRoot = fs.existsSync(snapshot.root) ? fs.realpathSync(snapshot.root) : snapshot.root;
  return path.relative(realRoot, resolvedFile).split(path.sep).join('/');
};

const computeSnapshotHash = (configuration: string, files: Snapshot['files']): string =>
  crypto.createHash('sha256').update(JSON.stringify({ configuration, files })).digest('hex');

const readContainedFile = (root: string, relPath: string): string | null => {
  if (!relPath.endsWith('.ashfox') || relPath.startsWith('..') || path.isAbsolute(relPath)) {
    return null;
  }
  const full = path.resolve(root, relPath);
  const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
  if (!full.startsWith(realRoot + path.sep) || !fs.existsSync(full)) return null;
  return fs.readFileSync(full, 'utf8');
};

const expandRelativeImports = (
  root: string,
  initial: Snapshot['files'],
): readonly { readonly path: string; readonly source: string }[] => {
  const byPath = new Map(initial.map((f) => [f.path, f]));
  const queue = [...initial];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const spec of inspectNativeSource(cur.source, cur.path).imports) {
      if (isVirtualLibrarySpecifier(spec) || !spec.startsWith('.')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(cur.path), spec));
      if (byPath.has(target)) continue;
      const source = readContainedFile(root, target);
      if (source === null) continue;
      const added = { path: target, source };
      byPath.set(target, added);
      queue.push(added);
    }
  }
  return [...byPath.values()];
};

const expandWorldSnapshot = (snapshot: Snapshot): Snapshot => {
  const pkg = snapshot.config.packages[0];
  const entry = pkg?.manifest.entries[0];
  if (!pkg || !entry) return snapshot;
  const entryPath = joinPackagePath(pkg.root, entry.path);
  const entryFile = snapshot.files.find((f) => f.path === entryPath);
  if (!entryFile || inspectNativeSource(entryFile.source, entryPath).kind !== 'world') {
    return snapshot;
  }
  const merged = mergeVirtualLibraryFiles(snapshot.files, loadBundledStdLibrary(), (p, s) => ({
    path: p,
    source: s,
  }));
  if (merged.length === snapshot.files.length) return snapshot;
  const files = [...merged].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    ...snapshot,
    files,
    hash: computeSnapshotHash(snapshot.configuration, files),
  };
};

const expandWorldRenderFiles = (snapshot: Snapshot): Snapshot['files'] => {
  if (!snapshot.root || !fs.existsSync(snapshot.root)) return snapshot.files;
  const withRelative = expandRelativeImports(snapshot.root, snapshot.files);
  return mergeVirtualLibraryFiles(withRelative, loadBundledStdLibrary(), (p, s) => ({
    path: p,
    source: s,
  }));
};

export const readObservationFileSnapshot = (file: string): Snapshot => {
  const resolved = resolveInputFile(file);
  try {
    return expandWorldSnapshot(readSingleSnapshot(resolved));
  } catch (error) {
    if (!(error instanceof BuildFailure) || error.code !== 'source.import') throw error;
    try {
      const workspace = readSnapshot(resolved);
      return narrowSnapshotToEntries(workspace, [workspaceRelativePath(workspace, resolved)]);
    } catch {
      throw error;
    }
  }
};

export const sealObservation = (input: SourceInput): Snapshot => {
  if (!input.file) return sealMemorySnapshot(input);
  const resolved = resolveInputFile(input.file);
  if (!resolved.endsWith('.ashfox'))
    throw new BuildFailure('observe.input', 'Expected a single .ashfox source file', 2);
  return readObservationFileSnapshot(resolved);
};

const needsSpriteAudit = (
  declarations: Prepared['declarations'],
  options?: PrepareOptions,
): boolean =>
  options?.spriteAudit === true ||
  (options?.previewView !== undefined &&
    declarations.previews.find((p) => p.name === options.previewView)?.sheet === 'inspect');

const prepareSprite = (
  compiled: ReturnType<typeof checkSnapshot>,
  product: Extract<ReturnType<typeof checkSnapshot>['products'][number], { kind: 'sprite' }>,
  products: Prepared['products'],
  files: Prepared['files'],
  includeAudit: boolean,
): Prepared => ({
  kind: 'sprite',
  revision: compiled.sourceHash,
  declarations: product.declarations,
  products,
  files,
  sprite: {
    profile: product.sprite.profile,
    png: product.sprite.png,
    rgba: product.sprite.raster.rgba.copy(),
    ...(includeAudit
      ? {
          audit: evaluateSpriteQuality({
            profile: product.sprite.profile,
            raster: product.sprite.raster,
            telemetry: product.sprite.telemetry,
          }),
        }
      : {}),
    receipt: product.sprite.receipt,
    evidence: product.sprite.evidence,
    stages: {
      silhouette: encodeCanonicalPng(product.sprite.stages.silhouette),
      shade: encodeCanonicalPng(product.sprite.stages.shade),
      grain: encodeCanonicalPng(product.sprite.stages.grain),
    },
  },
});

const entryId = (entry: { readonly packageName: string; readonly entryName: string }): string =>
  `${entry.packageName}/${entry.entryName}`;

const isSingleWorldSnapshot = (snapshot: Snapshot): boolean => {
  const entries = snapshot.config.packages.flatMap((pkg) =>
    pkg.manifest.entries.map((entry) => joinPackagePath(pkg.root, entry.path)),
  );
  if (entries.length !== 1) return false;
  const entryPath = entries[0]!;
  const entryFile = snapshot.files.find((f) => f.path === entryPath);
  return Boolean(entryFile && inspectNativeSource(entryFile.source, entryPath).kind === 'world');
};

const prepareWorldView = (snapshot: Snapshot, previewView: string): Prepared => {
  const prepared = prepareWorldSnapshot(snapshot);
  const spec = prepared.declarations.previews.find((p) => p.name === previewView);
  const view = spec || previewView === 'default' ? buildPreviewView(spec) : null;
  const bundle =
    view && view.camera !== 'top'
      ? buildWorldViewGltfBundle(prepared.world, resolveWorldViewCamera(prepared.world, view))
      : undefined;
  return {
    kind: 'world',
    revision: snapshot.hash,
    declarations: prepared.declarations,
    products: [{ kind: 'world', entry: prepared.entry }],
    worldView: {
      world: prepared.world,
      bundle,
      sourcePath: prepared.sourcePath,
      workspace: snapshot.config,
    },
    files: expandWorldRenderFiles(snapshot),
  };
};

const prepareWorldViewAsync = async (
  snapshot: Snapshot,
  previewView: string,
  signal?: AbortSignal,
): Promise<Prepared> => {
  const prepared = prepareWorldSnapshot(snapshot);
  traceRender('world compiled');
  const spec = prepared.declarations.previews.find((p) => p.name === previewView);
  const view = spec || previewView === 'default' ? buildPreviewView(spec) : null;
  let bundle: WorldViewPrepared['bundle'];
  if (view && view.camera !== 'top') {
    const coords = selectVisibleWorldChunks(
      prepared.world.heightfield,
      resolveWorldViewCamera(prepared.world, view),
    );
    bundle = await compileWorldBundleParallel(prepared.world, { signal, coordinates: coords });
    const total = prepared.world.heightfield.chunksPerAxis ** 2;
    traceRender(`world chunks ${coords.length}/${total}`);
  }
  return {
    kind: 'world',
    revision: snapshot.hash,
    declarations: prepared.declarations,
    products: [{ kind: 'world', entry: prepared.entry }],
    worldView: {
      world: prepared.world,
      bundle,
      sourcePath: prepared.sourcePath,
      workspace: snapshot.config,
    },
    files: expandWorldRenderFiles(snapshot),
  };
};

/** Async observation preparation that builds view-scoped world chunks in parallel across cores. */
export const prepareObservation = async (
  snapshot: Snapshot,
  options?: PrepareOptions,
  signal?: AbortSignal,
): Promise<Prepared> => {
  if (options?.previewView !== undefined && isSingleWorldSnapshot(snapshot)) {
    return prepareWorldViewAsync(snapshot, options.previewView, signal);
  }
  return prepare(snapshot, options);
};

/** Compiles a single-entry observation snapshot; callers narrow the snapshot, never select here. */
type CheckedProduct = ReturnType<typeof checkSnapshot>['products'][number];

/** World products carry their world view (and its workspace) beside the expanded render files. */
const productRenderFiles = (product: CheckedProduct, snapshot: Snapshot) =>
  product.kind === 'world'
    ? {
        worldView: {
          world: product.world,
          bundle: product.bundle,
          sourcePath: product.sourcePath,
          workspace: snapshot.config,
        },
        files: expandWorldRenderFiles(snapshot),
      }
    : { files: snapshot.files };

export const prepare = (snapshot: Snapshot, options?: PrepareOptions): Prepared => {
  if (options?.previewView !== undefined && isSingleWorldSnapshot(snapshot)) {
    return prepareWorldView(snapshot, options.previewView);
  }
  const compiled = checkSnapshot(snapshot),
    product = compiled.products[0],
    products = compiled.products.map((entry) => ({ kind: entry.kind, entry: entry.entry }));
  if (!product) throw new BuildFailure('observe.entry', 'The snapshot declares no entry', 2);
  if (new Set(compiled.products.map((p) => entryId(p.entry))).size > 1)
    throw new BuildFailure('observe.entry', 'Observation snapshots must declare one entry', 2);
  if (product.kind === 'sprite')
    return prepareSprite(
      compiled,
      product,
      products,
      snapshot.files,
      needsSpriteAudit(product.declarations, options),
    );
  if (product.kind === 'structure')
    return {
      kind: 'structure',
      revision: compiled.sourceHash,
      declarations: product.declarations,
      products,
      product,
      document: product.structure.document,
      files: snapshot.files,
    };
  if (product.kind !== 'model')
    return {
      kind: product.kind,
      revision: compiled.sourceHash,
      declarations: product.declarations,
      products,
      product,
      ...productRenderFiles(product, snapshot),
    };
  const opened = openAssetProject({
    workspace: product.workspace,
    entry: product.entry,
    identity: { id: 'observe', revision: compiled.buildKey, createdAt: '2000-01-01T00:00:00.000Z' },
  });
  if (!opened.ok)
    throw new SourceFailureError(workspaceFailures(opened.diagnostics, product.sourcePath));
  return {
    kind: 'model',
    revision: compiled.sourceHash,
    declarations: product.declarations,
    products,
    product,
    project: opened.project,
    document: opened.project.document,
    files: snapshot.files,
  };
};
