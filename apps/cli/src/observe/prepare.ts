import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  loadBundledStdLibrary,
  readSingleSnapshot,
  readSnapshot,
  readStandalone,
  checkSnapshot,
  type Snapshot,
} from '@ashfox/asset-build';
import {
  openAssetProject,
  SourceFailureError,
  workspaceFailures,
  encodeCanonicalPng,
  inspectNativeSource,
  isStdLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  mergeVirtualLibraryFiles,
  readDirectoryWorkspace,
} from '@ashfox/engine-core';
import type { Prepared, SourceInput } from './contract';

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
  const root = path.resolve('/ashfox-memory', 'assets');
  const snapshot = readStandalone(path.join(root, name), (file, limit) => {
    const relative = path.relative(root, file).split(path.sep).join('/');
    const source = memory[relative];
    if (typeof source !== 'string' || Buffer.byteLength(source) > limit)
      throw new BuildFailure(
        'observe.source',
        'Missing or oversized memory source: ' + relative,
        2,
      );
    return source;
  });
  if (
    snapshot.files.filter((f) => !isStdLibraryLogicalPath(f.path)).length !==
    Object.keys(memory).length
  )
    throw new BuildFailure('observe.source', 'Memory sources must all be reachable', 2);
  return snapshot;
};

const joinPkgPath = (root: string, file: string): string => [root, file].filter(Boolean).join('/');

const enqueueModuleImport = (
  spec: string,
  cur: string,
  byAlias: ReadonlyMap<string, { readonly pkg: string; readonly filePath: string }>,
  usedPkgs: Set<string>,
  queue: string[],
): void => {
  if (isVirtualLibrarySpecifier(spec)) return;
  if (spec.startsWith('.')) {
    queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(cur), spec)));
    return;
  }
  const hit = byAlias.get(spec);
  if (!hit) return;
  usedPkgs.add(hit.pkg);
  queue.push(hit.filePath);
};

const collectUsedModuleClosure = (
  entryPath: string,
  ownerName: string,
  packages: Snapshot['config']['packages'],
  snapshotFiles: Snapshot['files'],
): { readonly usedPaths: ReadonlySet<string>; readonly usedPkgs: ReadonlySet<string> } => {
  const byAlias = new Map<string, { readonly pkg: string; readonly filePath: string }>();
  for (const pkg of packages) {
    for (const mod of pkg.manifest.modules) {
      const sub = mod.subpath.replace(/^\.\//u, '');
      byAlias.set(`${pkg.name}/${sub}`, {
        pkg: pkg.name,
        filePath: joinPkgPath(pkg.root, mod.path),
      });
    }
  }
  const filesByPath = new Map(snapshotFiles.map((f) => [f.path, f]));
  const entryFile = filesByPath.get(entryPath);
  const isWorldEntry =
    entryFile !== undefined && inspectNativeSource(entryFile.source, entryPath).kind === 'world';
  const usedPaths = new Set<string>();
  const usedPkgs = new Set<string>([ownerName]);
  const queue = [entryPath];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (usedPaths.has(cur)) continue;
    usedPaths.add(cur);
    if (isWorldEntry && cur !== entryPath) continue;
    const file = filesByPath.get(cur);
    if (!file) continue;
    for (const spec of inspectNativeSource(file.source, cur).imports) {
      enqueueModuleImport(spec, cur, byAlias, usedPkgs, queue);
    }
  }
  return { usedPaths, usedPkgs };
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
  const entryPath = joinPkgPath(pkg.root, entry.path);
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

const buildNarrowedConfig = (
  snapshot: Snapshot,
  basePackages: Snapshot['config']['packages'],
  extraModules: readonly { readonly subpath: string; readonly path: string }[],
): string => {
  const packages =
    extraModules.length > 0
      ? [
          ...basePackages,
          {
            name: 'narrowed_deps',
            root: '',
            manifest: {
              format: 'ashfox-package' as const,
              version: 1 as const,
              entries: [],
              modules: extraModules,
              dependencies: [],
            },
          },
        ]
      : basePackages;
  return JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: snapshot.config.name,
    packages,
    include: snapshot.config.include,
    ignore: snapshot.config.ignore,
    build: { directory: snapshot.config.build.directory },
    exports: [],
  });
};

/** Narrows a workspace snapshot to one declared entry and its import closure; null when `rel` is not an entry. */
export const narrowSnapshotToEntry = (snapshot: Snapshot, rel: string): Snapshot | null => {
  const owner = snapshot.config.packages.find((p) =>
    p.manifest.entries.some((e) => joinPkgPath(p.root, e.path) === rel),
  );
  if (!owner) return null;
  const entry = owner.manifest.entries.find((e) => joinPkgPath(owner.root, e.path) === rel)!;
  const { usedPaths, usedPkgs } = collectUsedModuleClosure(
    rel,
    owner.name,
    snapshot.config.packages,
    snapshot.files,
  );
  const basePackages = snapshot.config.packages
    .filter((p) => usedPkgs.has(p.name))
    .map((p) => ({
      ...p,
      manifest: {
        ...p.manifest,
        entries: p.name === owner.name ? [entry] : [],
        modules: p.manifest.modules.filter((m) => usedPaths.has(joinPkgPath(p.root, m.path))),
        dependencies: p.manifest.dependencies.filter((d) => usedPkgs.has(d.name)),
      },
    }));
  const declared = new Set<string>([
    rel,
    ...basePackages.flatMap((p) => p.manifest.modules.map((m) => joinPkgPath(p.root, m.path))),
  ]);
  const extraModules = [...usedPaths]
    .filter((p) => !declared.has(p))
    .sort()
    .map((p, i) => ({ subpath: `./dep${i}`, path: p }));
  const configuration = buildNarrowedConfig(snapshot, basePackages, extraModules);
  const files = snapshot.files.filter(
    (f) => isStdLibraryLogicalPath(f.path) || usedPaths.has(f.path),
  );
  return {
    ...snapshot,
    configuration,
    config: readDirectoryWorkspace(configuration),
    files,
    hash: computeSnapshotHash(configuration, files),
  };
};

export const readObservationFileSnapshot = (file: string): Snapshot => {
  const resolved = resolveInputFile(file);
  try {
    return expandWorldSnapshot(readSingleSnapshot(resolved));
  } catch (error) {
    if (!(error instanceof BuildFailure) || error.code !== 'source.import') throw error;
    try {
      const workspace = readSnapshot(resolved);
      const narrowed = narrowSnapshotToEntry(workspace, workspaceRelativePath(workspace, resolved));
      if (narrowed) return narrowed;
    } catch {
      throw error;
    }
    throw error;
  }
};

export const sealObservation = (input: SourceInput): Snapshot => {
  if (!input.file) return sealMemorySnapshot(input);
  const resolved = resolveInputFile(input.file);
  if (!resolved.endsWith('.ashfox'))
    throw new BuildFailure('observe.input', 'Expected a single .ashfox source file', 2);
  return readObservationFileSnapshot(resolved);
};

const prepareSprite = (
  compiled: ReturnType<typeof checkSnapshot>,
  product: Extract<ReturnType<typeof checkSnapshot>['products'][number], { kind: 'sprite' }>,
  products: Prepared['products'],
  files: Prepared['files'],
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
    receipt: product.sprite.receipt,
    evidence: product.sprite.evidence,
    telemetry: product.sprite.telemetry,
    stages: {
      silhouette: encodeCanonicalPng(product.sprite.stages.silhouette),
      shade: encodeCanonicalPng(product.sprite.stages.shade),
      grain: encodeCanonicalPng(product.sprite.stages.grain),
    },
  },
});

const entryId = (entry: { readonly packageName: string; readonly entryName: string }): string =>
  `${entry.packageName}/${entry.entryName}`;

/** Compiles a single-entry observation snapshot; callers narrow the snapshot, never select here. */
export const prepare = (snapshot: Snapshot): Prepared => {
  const compiled = checkSnapshot(snapshot),
    product = compiled.products[0],
    products = compiled.products.map((entry) => ({ kind: entry.kind, entry: entry.entry }));
  if (!product) throw new BuildFailure('observe.entry', 'The snapshot declares no entry', 2);
  if (new Set(compiled.products.map((p) => entryId(p.entry))).size > 1)
    throw new BuildFailure('observe.entry', 'Observation snapshots must declare one entry', 2);
  if (product.kind === 'sprite') return prepareSprite(compiled, product, products, snapshot.files);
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
      files: product.kind === 'world' ? expandWorldRenderFiles(snapshot) : snapshot.files,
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
