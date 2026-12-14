import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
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
  canonicalSourceNewlines,
  openAssetProject,
  selectVisibleWorldChunks,
  SourceFailureError,
  workspaceFailures,
  encodeCanonicalPng,
  evaluateSpriteQuality,
  inspectNativeSource,
  joinPackagePath,
  mergeSettingsOverrides,
  type SpriteProduct,
  type WorldGltfBundle,
} from '@ashfox/engine-core';
import type { Prepared, PrepareOptions, SourceInput, WorldViewPrepared } from './contract';
import { requireChromeExecutable } from './chrome';
import { traceRender } from './trace';
import { indexPreviews, resolveValidatedPreviewView } from './viewValidation';
import { notifyRendererWarmup } from './warmup';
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
    return canonicalSourceNewlines(source);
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
  const requestedName = input.name ?? 'main.ashfox';
  if (!isSafeMemoryPath(requestedName)) {
    throw new BuildFailure('observe.name', 'name must be a relative path ending in .ashfox', 2);
  }
  const name = path.posix.normalize(requestedName);
  const files = input.files ?? {};
  for (const key of Object.keys(files)) {
    if (key.includes('..') || key.includes('\\') || path.isAbsolute(key))
      throw new BuildFailure('observe.path', key, 2);
    if (path.posix.normalize(key) === name)
      throw new BuildFailure('observe.source', 'Entry is duplicated in files', 2);
  }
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

const selectWorkspaceEntry = (file: string, standalone?: Snapshot): Snapshot => {
  const workspace = readSnapshot(file);
  if (workspace.hash === standalone?.hash) return standalone;
  return narrowSnapshotToEntries(workspace, [workspaceRelativePath(workspace, file)]);
};

export const readObservationFileSnapshot = (file: string): Snapshot => {
  const resolved = resolveInputFile(file);
  if (!resolved.endsWith('.ashfox'))
    throw new BuildFailure('observe.input', 'Expected a single .ashfox source file', 2);
  let standalone: Snapshot;
  try {
    standalone = readSingleSnapshot(resolved);
  } catch (error) {
    if (!(error instanceof BuildFailure) || error.code !== 'source.import') throw error;
    try {
      return selectWorkspaceEntry(resolved);
    } catch {
      throw error;
    }
  }
  if (!isSingleWorldSnapshot(standalone)) return standalone;
  try {
    return selectWorkspaceEntry(resolved, standalone);
  } catch (error) {
    if (error instanceof BuildFailure && error.code === 'source.entry') return standalone;
    throw error;
  }
};

export const sealObservation = (input: SourceInput): Snapshot => {
  const snapshot = input.file ? readObservationFileSnapshot(input.file) : sealMemorySnapshot(input);
  void traceRender('snapshot sealed');
  return snapshot;
};

const prepareSpritePreview = (
  sprite: SpriteProduct,
  declarations: Prepared['declarations'],
  snapshot: Snapshot,
  options: Extract<PrepareOptions, { readonly previewViews: readonly string[] }>,
): Prepared['sprite'] => {
  const viewName = options.previewViews[0];
  const spec = declarations.previews.find((p) => p.name === viewName);
  // Preserve the render adapter's unknown-view diagnostic without preparing any media.
  if (!spec && viewName !== 'default') return undefined;
  const view = buildPreviewView(spec);
  if (view.sheet === 'inspect') {
    return {
      kind: 'inspect-sheet',
      profile: sprite.profile,
      width: sprite.raster.width,
      height: sprite.raster.height,
      rgba: sprite.raster.rgba.copy(),
      audit: prepareSpriteAudit(sprite, snapshot, options),
    };
  }
  const stage = view.stage;
  if (stage === 'final') return { kind: 'stage', stage, png: sprite.png };
  if (stage === 'silhouette' || stage === 'shade' || stage === 'grain')
    return {
      kind: 'stage',
      stage,
      png: encodeCanonicalPng(sprite.stages[stage]),
    };
  return undefined;
};

const prepareSpriteAudit = (sprite: SpriteProduct, snapshot: Snapshot, options?: PrepareOptions) =>
  evaluateSpriteQuality(sprite, {
    settings: mergeSettingsOverrides(snapshot.config.settings, options?.settings),
  });

const prepareSprite = (
  compiled: ReturnType<typeof checkSnapshot>,
  product: Extract<ReturnType<typeof checkSnapshot>['products'][number], { kind: 'sprite' }>,
  products: Prepared['products'],
  snapshot: Snapshot,
  options?: PrepareOptions,
): Prepared => {
  const sprite = product.sprite;
  const payload: Prepared['sprite'] = options?.spriteAudit
    ? {
        kind: 'evidence',
        receipt: sprite.receipt,
        evidence: sprite.evidence,
        audit: prepareSpriteAudit(sprite, snapshot, options),
      }
    : options?.devView
      ? {
          kind: 'dev',
          png: sprite.png,
          audit: prepareSpriteAudit(sprite, snapshot, options),
        }
      : options
        ? prepareSpritePreview(sprite, product.declarations, snapshot, options)
        : undefined;
  return {
    kind: 'sprite',
    revision: compiled.sourceHash,
    declarations: product.declarations,
    products,
    files: snapshot.files,
    sprite: payload,
  };
};

const entryId = (entry: { readonly packageName: string; readonly entryName: string }): string =>
  `${entry.packageName}/${entry.entryName}`;

const isSingleWorldSnapshot = (snapshot: Snapshot): boolean => {
  const entries = snapshot.config.packages.flatMap((pkg) =>
    pkg.manifest.entries.map((entry) => joinPackagePath(pkg.root, entry.path)),
  );
  if (entries.length !== 1) return false;
  const entryPath = entries[0]!;
  const entryFile = snapshot.files.find((f) => f.path === entryPath);
  return (
    entryFile !== undefined && inspectNativeSource(entryFile.source, entryPath).kind === 'world'
  );
};

const prepareWorldView = async (
  snapshot: Snapshot,
  {
    previewViews,
    controls,
    warmupChannel,
  }: Extract<PrepareOptions, { readonly previewViews: readonly string[] }>,
  signal?: AbortSignal,
): Promise<Prepared> => {
  let usesWebgl = false;
  let prepared: ReturnType<typeof prepareWorldSnapshot>;
  try {
    prepared = prepareWorldSnapshot(snapshot, undefined, {
      previewViews,
      controls,
      onPerspectiveView: () => {
        usesWebgl = true;
      },
    });
  } catch (error) {
    // An earlier WebGL view needs Chrome before a later unknown name is reached.
    // Probe only the executable so invalid batches never start the renderer.
    if (usesWebgl && error instanceof BuildFailure && error.code === 'observe.view')
      requireChromeExecutable();
    throw error;
  }
  await traceRender('world compiled');
  const previews = indexPreviews(prepared.declarations);
  const selections = new Map<string, ReturnType<typeof resolveValidatedPreviewView>>();
  for (const name of previewViews) {
    const selection = resolveValidatedPreviewView(
      'world',
      prepared.declarations,
      name,
      false,
      controls,
      previews,
    );
    selections.set(name, selection);
  }
  if (warmupChannel && usesWebgl) notifyRendererWarmup(warmupChannel);
  const bundles = await prepareWorldBundles(prepared.world, selections, signal);
  // Bundles already own the atlas. Keep compiler-local sprite raster methods off the worker wire.
  const { floraSprites: _sprites, ...world } = prepared.world;
  return {
    kind: 'world',
    revision: snapshot.hash,
    declarations: prepared.declarations,
    products: [{ kind: 'world', entry: prepared.entry }],
    worldView: {
      selections,
      world,
      bundles,
      sourcePath: prepared.sourcePath,
      workspace: snapshot.config,
    },
    files: snapshot.files,
  };
};

const prepareWorldBundles = async (
  world: WorldViewPrepared['world'],
  selections: WorldViewPrepared['selections'],
  signal?: AbortSignal,
): Promise<WorldViewPrepared['bundles']> => {
  const byChunks = new Map<string, WorldGltfBundle>();
  const byView = new Map<string, WorldGltfBundle>();
  for (const [name, { view }] of selections) {
    if (view.camera === 'top') continue;
    const coords = selectVisibleWorldChunks(world.heightfield, resolveWorldViewCamera(world, view));
    const key = JSON.stringify([...coords].sort(([ax, az], [bx, bz]) => az - bz || ax - bx));
    let bundle = byChunks.get(key);
    if (!bundle) {
      bundle = await compileWorldBundleParallel(world, {
        signal,
        coordinates: coords,
      });
      byChunks.set(key, bundle);
      await traceRender(`world chunks ${coords.length}/${world.heightfield.chunksPerAxis ** 2}`);
    }
    byView.set(name, bundle);
  }
  return byView;
};

/** Async observation preparation that builds view-scoped world chunks in parallel across cores. */
export const prepareObservation = async (
  snapshot: Snapshot,
  options?: PrepareOptions,
  signal?: AbortSignal,
): Promise<Prepared> => {
  if (options?.previewViews !== undefined && isSingleWorldSnapshot(snapshot)) {
    return prepareWorldView(snapshot, options, signal);
  }
  return prepare(snapshot, options);
};

/** Compiles a single-entry observation snapshot; callers narrow the snapshot, never select here. */
export const prepare = (snapshot: Snapshot, options?: PrepareOptions): Prepared => {
  if (options?.previewViews && options.previewViews.length > 1) {
    throw new BuildFailure('observe.arguments', 'Multiple --view values require a world source', 2);
  }
  const compiled = checkSnapshot(snapshot, options?.settings),
    product = compiled.products[0],
    products = compiled.products.map((entry) => ({
      kind: entry.kind,
      entry: entry.entry,
    }));
  if (!product) throw new BuildFailure('observe.entry', 'The snapshot declares no entry', 2);
  if (new Set(compiled.products.map((p) => entryId(p.entry))).size > 1)
    throw new BuildFailure('observe.entry', 'Observation snapshots must declare one entry', 2);
  if (product.kind === 'sprite')
    return prepareSprite(compiled, product, products, snapshot, options);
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
      files: snapshot.files,
    };
  const opened = openAssetProject({
    workspace: product.workspace,
    entry: product.entry,
    identity: {
      id: 'observe',
      revision: compiled.buildKey,
      createdAt: '2000-01-01T00:00:00.000Z',
    },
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
