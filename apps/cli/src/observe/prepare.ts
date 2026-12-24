import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  narrowSnapshotToEntries,
  readSingleSnapshot,
  readSnapshot,
  readStandalone,
  checkSnapshot,
  regionalSourceOf,
  resolveBuildOptions,
  worldGenerationFiles,
  type Snapshot,
} from '@ashfox/asset-build';
import {
  canonicalSourceNewlines,
  openCompiledModelProject,
  SourceFailureError,
  workspaceFailures,
  encodeCanonicalPng,
  evaluateSpriteQuality,
  inspectNativeSource,
  joinPackagePath,
  mergeSettingsOverrides,
  type SpriteProduct,
} from '@ashfox/engine-core';
import {
  openRegionalWorld,
  regionalFacts,
  resolveRegionalViews,
} from '@ashfox/engine-core/exports/regional';
import type { RenderControls } from '@ashfox/render-core/observation/contract';
import type { Prepared, PrepareOptions, SourceInput } from './contract';
import { requireChromeExecutable } from './chrome';
import { memoryKey } from './read';
import { traceRender } from './trace';
import { indexPreviews, resolveValidatedPreviewView } from './viewValidation';
import { notifyRendererWarmup } from './warmup';
import { buildPreviewView } from './worldView';

interface ViewRequest {
  readonly previewViews: readonly string[];
  readonly controls?: RenderControls;
}

const isSafeMemoryPath = (value: string): boolean =>
  Boolean(value) &&
  value.endsWith('.ashfox') &&
  !value.startsWith('/') &&
  !value.includes('..') &&
  !value.includes('\\');

const traceMemoryStandalone = (memory: Readonly<Record<string, string>>, entryName: string) => {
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
  if (!isSafeMemoryPath(entryKey)) throw new BuildFailure('observe.path', entryKey, 2);
  const { visited } = traceMemoryStandalone(files, entryKey);
  const deps: Record<string, string> = {};
  for (const key of visited) {
    if (key !== entryKey && Object.prototype.hasOwnProperty.call(files, key))
      deps[key] = files[key]!;
  }
  return deps;
};

const sealMemorySnapshot = (input: SourceInput): Snapshot => {
  const requestedName = input.name ?? 'main.ashfox';
  if (!isSafeMemoryPath(requestedName)) {
    throw new BuildFailure('observe.name', 'name must be a relative path ending in .ashfox', 2);
  }
  const name = path.posix.normalize(requestedName);
  const files = input.files ?? {};
  if (Object.hasOwn(files, name))
    throw new BuildFailure('observe.source', 'Entry is duplicated in files', 2);
  const memory = { ...files, [name]: input.source! };
  const { snapshot, visited } = traceMemoryStandalone(memory, name);
  const reachable = new Set(visited);
  for (const target of Object.values(input.equipment ?? {})) {
    const memKey = memoryKey(target);
    if (memKey === undefined || !Object.hasOwn(files, memKey)) continue;
    if (!isSafeMemoryPath(memKey)) throw new BuildFailure('observe.path', memKey, 2);
    for (const key of traceMemoryStandalone(memory, memKey).visited) reachable.add(key);
  }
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

/** The only entry of a snapshot, when it is a world. */
export const singleWorldEntry = (snapshot: Snapshot) => {
  const entries = snapshot.config.packages.flatMap((pkg) =>
    pkg.manifest.entries.map((entry) => ({
      packageName: pkg.name,
      path: joinPackagePath(pkg.root, entry.path),
    })),
  );
  const [entry] = entries;
  if (!entry || entries.length !== 1) return undefined;
  const file = snapshot.files.find((f) => f.path === entry.path);
  return file && inspectNativeSource(file.source, entry.path).kind === 'world' ? entry : undefined;
};

const selectWorkspaceEntry = (file: string, standalone?: Snapshot): Snapshot => {
  const workspace = readSnapshot(file);
  if (workspace.hash === standalone?.hash) return standalone;
  return narrowSnapshotToEntries(workspace, [workspaceRelativePath(workspace, file)]);
};

export const readObservationFileSnapshot = (file: string): Snapshot => {
  const requested = path.resolve(file);
  const resolved = path.join(fs.realpathSync(path.dirname(requested)), path.basename(requested));
  if (!resolved.endsWith('.ashfox'))
    throw new BuildFailure('observe.input', 'Expected a single .ashfox source file', 2);
  let standalone: Snapshot;
  try {
    standalone = readSingleSnapshot(resolved);
  } catch (error) {
    if (!(error instanceof BuildFailure) || error.code !== 'source.import') throw error;
    return selectWorkspaceEntry(resolved);
  }
  if (!singleWorldEntry(standalone)) return standalone;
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

const spriteAudit = (sprite: SpriteProduct, snapshot: Snapshot, options?: PrepareOptions) =>
  evaluateSpriteQuality(sprite, {
    settings: mergeSettingsOverrides(snapshot.config.settings, options?.settings),
  });

/** The named views, resolved before the world is built so that a wrong one costs no build. */
const resolveViews = (
  source: ReturnType<typeof regionalSourceOf>,
  { previewViews, controls }: ViewRequest,
) => {
  let usesChrome = false;
  try {
    const declarations = resolveRegionalViews(source, {
      previewViews,
      controls,
      onView: () => {
        usesChrome = true;
      },
    });
    const previews = indexPreviews(declarations);
    const selections = new Map(
      previewViews.map((name) => [
        name,
        resolveValidatedPreviewView('world', declarations, name, false, controls, previews),
      ]),
    );
    return { declarations, selections, usesChrome };
  } catch (error) {
    const failure = error instanceof SourceFailureError ? error.diagnostics[0] : undefined;
    const code = failure?.code;
    // An earlier view needs Chrome before a later unknown name is reached.
    // Probe only the executable so invalid batches never start the renderer.
    const viewFailure = code === 'observe.view' || (error as BuildFailure).code === 'observe.view';
    if (usesChrome && viewFailure) requireChromeExecutable();
    if (code === 'observe.view' || code === 'observe.option')
      throw new BuildFailure(code, failure!.message, 2);
    throw error;
  }
};

const prepareWorld = async (
  snapshot: Snapshot,
  entry: NonNullable<ReturnType<typeof singleWorldEntry>>,
  options: PrepareOptions | undefined,
  signal?: AbortSignal,
): Promise<Prepared> => {
  const { settings } = resolveBuildOptions(
    snapshot,
    options?.settings ? { settings: options.settings } : undefined,
  );
  const source = regionalSourceOf(snapshot, entry.path, settings);
  const request = options?.previewViews !== undefined ? options : { previewViews: [] };
  const { declarations, selections, usesChrome } = resolveViews(source, request);
  const world = openRegionalWorld(source);
  if (options?.previewViews !== undefined && options.warmupChannel && usesChrome)
    notifyRendererWarmup(options.warmupChannel);
  const { files: artifacts, warnings } = await worldGenerationFiles(world, { signal });
  await traceRender('world published');
  const files = new Map(artifacts.map(({ path: name, bytes }) => [name, bytes]));
  const facts = regionalFacts((name) => files.get(name)!);
  return {
    kind: 'world',
    revision: snapshot.hash,
    declarations,
    products: [{ kind: 'world', entry: { packageName: entry.packageName, entryName: world.name } }],
    worldView: { selections, files, facts },
    files: snapshot.files,
    warnings,
  };
};

/** Async observation preparation: a world is published as a build of it would be. */
export const prepareObservation = async (
  snapshot: Snapshot,
  options?: PrepareOptions,
  signal?: AbortSignal,
): Promise<Prepared> => {
  const world = singleWorldEntry(snapshot);
  return world ? prepareWorld(snapshot, world, options, signal) : prepare(snapshot, options);
};

/** Compiles a single-entry observation snapshot; callers narrow the snapshot, never select here. */
export const prepare = (snapshot: Snapshot, options?: PrepareOptions): Prepared => {
  if (options?.previewViews && options.previewViews.length > 1) {
    throw new BuildFailure('observe.arguments', 'Multiple --view values require a world source', 2);
  }
  const compiled = checkSnapshot(snapshot, options?.settings);
  const product = compiled.products[0];
  if (!product) throw new BuildFailure('observe.entry', 'The snapshot declares no entry', 2);
  if (
    new Set(compiled.products.map((p) => `${p.entry.packageName}/${p.entry.entryName}`)).size > 1
  ) {
    throw new BuildFailure('observe.entry', 'Observation snapshots must declare one entry', 2);
  }
  const base = {
    revision: compiled.sourceHash,
    declarations: product.declarations,
    products: compiled.products.map((entry) => ({ kind: entry.kind, entry: entry.entry })),
    files: snapshot.files,
  };
  if (product.kind === 'sprite') {
    const s = product.sprite;
    let payload: Prepared['sprite'];
    if (options?.spriteAudit) {
      payload = {
        kind: 'evidence',
        receipt: s.receipt,
        evidence: s.evidence,
        audit: spriteAudit(s, snapshot, options),
      };
    } else if (options?.devView) {
      payload = { kind: 'dev', png: s.png, audit: spriteAudit(s, snapshot, options) };
    } else if (options?.previewViews) {
      const viewName = options.previewViews[0];
      const spec = product.declarations.previews.find((p) => p.name === viewName);
      // Preserve the render adapter's unknown-view diagnostic without preparing any media.
      if (spec || viewName === 'default') {
        const view = buildPreviewView(spec);
        if (view.sheet === 'inspect') {
          payload = {
            kind: 'inspect-sheet',
            profile: s.profile,
            width: s.raster.width,
            height: s.raster.height,
            rgba: s.raster.rgba.copy(),
            audit: spriteAudit(s, snapshot, options),
          };
        } else if (view.stage === 'final') {
          payload = { kind: 'stage', stage: 'final', png: s.png };
        } else if (
          view.stage === 'silhouette' ||
          view.stage === 'shade' ||
          view.stage === 'grain'
        ) {
          payload = {
            kind: 'stage',
            stage: view.stage,
            png: encodeCanonicalPng(s.stages[view.stage]),
          };
        }
      }
    }
    return { ...base, kind: 'sprite', sprite: payload };
  }
  if (product.kind === 'structure') {
    return { ...base, kind: 'structure', product, document: product.structure.document };
  }
  if (product.kind !== 'model') {
    return { ...base, kind: product.kind, product };
  }
  const opened = openCompiledModelProject(product, {
    id: 'observe',
    revision: compiled.buildKey,
    createdAt: '2000-01-01T00:00:00.000Z',
  });
  if (!opened.ok)
    throw new SourceFailureError(workspaceFailures(opened.diagnostics, product.sourcePath));
  return {
    ...base,
    kind: 'model',
    product,
    project: opened.project,
    document: opened.project.document,
  };
};
