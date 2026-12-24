import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  buildStructureGlbBytes,
  entrySourceImports,
  hasSettingsOverride,
  inspectNativeSource,
  joinPackagePath,
  mergeVirtualLibraryFiles,
  resolveWorkspaceImport,
  sliceWorkspace,
  validateSettingsLayer,
  withStandardAssets,
  worldNpcFile,
  worldModelBindings,
  type WorldModelBinding,
  worldModelFiles,
  type AshfoxSettingsOverride,
  type DirectoryFile,
  type DirectoryWorkspace,
  type WorldNpcFileKind,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  compileDirectoryWorkspace,
  type DirectoryProduct,
  exportStructureGlbParts,
  type WorldProduct,
} from '@ashfox/engine-core/exports/world';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact } from '../bundle/contract';
import { deliverNonWorldTarget, prepareNonWorldDelivery } from '../bundle/delivery/nonWorld';
import type { NonWorldCompiledProduct } from '../bundle/delivery/contract';
import { digest, json } from '../shared/digest';
import { loadBundledStdLibrary } from './stdlib';
import { assertNotAborted } from './workerPool';

export interface BuildWorldStructureSidecarTaskInput {
  readonly kind: 'build-world-structure-sidecar';
  readonly configuration: string;
  readonly files: readonly DirectoryFile[];
  readonly entryPath: string;
  readonly names: readonly string[];
  readonly settings?: AshfoxSettingsOverride;
}

export interface BuildWorldNpcSidecarTaskInput {
  readonly kind: 'build-world-npc-sidecar';
  readonly configuration: string;
  readonly files: readonly DirectoryFile[];
  readonly buildKey: string;
  readonly entryPath: string;
  readonly models: readonly WorldModelBinding[];
  readonly settings?: AshfoxSettingsOverride;
}

export type BuildWorldSidecarTaskInput =
  BuildWorldStructureSidecarTaskInput | BuildWorldNpcSidecarTaskInput;

export interface BuildWorldSidecarReply {
  readonly kind: 'build-world-sidecar';
  readonly files: readonly Artifact[];
}

export type WorldSidecarTaskRunner = (
  task: BuildWorldSidecarTaskInput,
  signal?: AbortSignal,
) => Promise<readonly Artifact[]>;

type WorldImportKind = 'structure' | 'model';
export type WorldImportOwner = {
  readonly source: {
    readonly id: string;
    readonly entryImports: readonly Pick<
      WorldProduct['source']['entryImports'][number],
      'kind' | 'path'
    >[];
  };
};
type ImportEntry = {
  readonly names: readonly string[];
  readonly sourceName: string;
  readonly path: string;
};

/** A world's source files and the workspace its imports and their package imports resolve in. */
export interface WorldImportSources {
  readonly sourcePath: string;
  readonly files: readonly DirectoryFile[];
  readonly workspace: DirectoryWorkspace;
  /** Caller or resolved settings overrides forwarded to sidecar compilation. */
  readonly settings?: AshfoxSettingsOverride;
}

interface WorldImportEntries {
  readonly entries: readonly ImportEntry[];
  /** Import-reachable workspace and std files of the entries. */
  readonly reachable: ReadonlySet<string>;
  readonly files: readonly DirectoryFile[];
}

/** World imports of `kind` whose unit id is needed, each id taken from its first import. */
const collectWorldImportEntries = (
  world: WorldImportOwner,
  kind: WorldImportKind,
  needed: ReadonlySet<string>,
  ownerPath: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  packages: DirectoryWorkspace['packages'],
): ImportEntry[] => {
  const entries: ImportEntry[] = [];
  const remaining = new Set(needed);
  const seenPaths = new Set<string>();
  for (const imp of world.source.entryImports) {
    if (imp.kind !== kind) continue;
    const resolved = resolveWorkspaceImport(packages, ownerPath, imp.path, true);
    if (!resolved || seenPaths.has(resolved)) continue;
    seenPaths.add(resolved);
    const file = filesByPath.get(resolved);
    if (!file) continue;
    const unit = inspectNativeSource(file.source, resolved);
    if (unit.kind !== kind) continue;
    const names = (unit.variantIds ?? [unit.id]).filter((id) => remaining.delete(id));
    if (names.length) entries.push({ names, sourceName: unit.id, path: resolved });
    if (remaining.size === 0) break;
  }
  assertImportsProvided(world, kind, remaining);
  return entries;
};

/** Effective workspace files reached through relative, package and virtual std imports. */
const collectImportClosure = (
  entryPaths: readonly string[],
  sources: WorldImportSources,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): Set<string> => {
  const seen = new Set<string>();
  const queue = [...entryPaths];
  const entries = entryPaths.flatMap((path) => {
    const file = filesByPath.get(path);
    return file ? [inspectNativeSource(file.source, path)] : [];
  });
  const kind = entries.some((e) => e.kind === 'structure') ? 'structure' : 'model';
  const designs = entries.some((e) => e.needsStructureDesigns);
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const file = cur === sources.sourcePath || seen.has(cur) ? undefined : filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    const meta = inspectNativeSource(file.source, cur);
    for (const spec of entrySourceImports(meta, kind, designs)) {
      const target = resolveWorkspaceImport(sources.workspace.packages, cur, spec, true);
      if (target) queue.push(target);
    }
  }
  return seen;
};

const effectiveImportFiles = (sources: WorldImportSources): ReadonlyMap<string, DirectoryFile> =>
  new Map(
    mergeVirtualLibraryFiles(sources.files, loadBundledStdLibrary(), (p, source) => ({
      path: p,
      source,
    })).map((f) => [f.path, f]),
  );

const resolveImportClosure = (
  entries: readonly ImportEntry[],
  sources: WorldImportSources,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): WorldImportEntries => {
  const reachable = collectImportClosure(
    entries.map((e) => e.path),
    sources,
    filesByPath,
  );
  return {
    entries,
    reachable,
    files: [...reachable].sort().map((p) => filesByPath.get(p)!),
  };
};

const IMPORT_NEEDS: Readonly<Record<WorldImportKind, string>> = {
  structure: 'settlements place structure',
  model: 'settlements need life models',
};

/** Fails closed naming the world and every needed id no import of `kind` provides. */
const assertImportsProvided = (
  world: WorldImportOwner,
  kind: WorldImportKind,
  missing: ReadonlySet<string>,
): void => {
  if (missing.size === 0) return;
  const names = [...missing].map((id) => `"${id}"`).join(', ');
  throw new BuildFailure(
    'source.import',
    `World "${world.source.id}" ${IMPORT_NEEDS[kind]} ${names} but no ${kind} import provides it`,
  );
};

/**
 * The needed world imports of `kind` with their import-reachable files and bundled std; fails
 * closed when an id has no import.
 */
const resolveWorldImportEntries = (
  world: WorldImportOwner,
  kind: WorldImportKind,
  needed: ReadonlySet<string>,
  sources: WorldImportSources,
): WorldImportEntries => {
  const filesByPath = effectiveImportFiles(sources);
  const entries = collectWorldImportEntries(
    world,
    kind,
    needed,
    sources.sourcePath,
    filesByPath,
    sources.workspace.packages,
  );
  return resolveImportClosure(entries, sources, filesByPath);
};

/** The workspace package with the deepest root containing `file`. */
const packageOf = (packages: DirectoryWorkspace['packages'], file: string) => {
  const owners = packages.filter((p) => p.root === '' || file.startsWith(`${p.root}/`));
  const pkg = owners.sort((a, b) => b.root.length - a.root.length)[0];
  if (!pkg) throw new BuildFailure('source.path', `${file} is outside every workspace package`);
  return pkg;
};

/**
 * The world's workspace sliced to the imported entries and the files they reach: each entry is
 * declared an entry of the package that owns it, everything else it reaches stays a module.
 */
const buildWorldImportWorkspace = (
  { entries, reachable, files }: WorldImportEntries,
  workspace: DirectoryWorkspace,
): string => {
  const entryPaths = new Set(entries.map((e) => e.path));
  const packages = withStandardAssets(workspace.packages, reachable);
  const owners = new Map(entries.map((e) => [e.path, packageOf(packages, e.path).name]));
  const packagesOverride = packages.map((p) => ({
    ...p,
    manifest: {
      ...p.manifest,
      entries: entries
        .filter((e) => owners.get(e.path) === p.name)
        .map((e) => ({
          name: e.sourceName,
          path: p.root ? e.path.slice(p.root.length + 1) : e.path,
        })),
      modules: p.manifest.modules.filter((m) => !entryPaths.has(joinPackagePath(p.root, m.path))),
    },
  }));
  return sliceWorkspace({
    config: workspace,
    packagesOverride,
    keepEntryPaths: entryPaths,
    keepModulePaths: reachable,
    dropEmptyPackages: true,
    includeUndeclaredDeps: true,
    stdPaths: files.map((f) => f.path),
  }).configJson;
};

/** Compiles resolved world import entries in the world's workspace against bundled std. */
const compileWorldImportEntries = (
  resolved: WorldImportEntries,
  workspace: DirectoryWorkspace,
  settings?: AshfoxSettingsOverride,
): readonly DirectoryProduct[] => {
  if (resolved.entries.length === 0) return [];
  const configJson = buildWorldImportWorkspace(resolved, workspace);
  const compiled = compileDirectoryWorkspace(
    configJson,
    resolved.files,
    loadBundledStdLibrary(),
    settings,
  );
  if (!compiled.ok) throw new Error(compiled.diagnostics.map((d) => d.message).join('; '));
  return compiled.products;
};

const settlementNeededIds = (
  world: Pick<WorldProduct, 'settlements'>,
  allowedStructures?: ReadonlySet<string>,
): Set<string> =>
  new Set(
    world.settlements
      .flatMap((s) => s.placements.map((p) => p.structure))
      .filter((id) => !allowedStructures || allowedStructures.has(id)),
  );

/** Compiles settlement structure GLBs referenced by a world product from source files. */
export const compileWorldSettlementStructures = (
  world: WorldImportOwner & Pick<WorldProduct, 'settlements'>,
  sources?: WorldImportSources,
  allowedStructures?: ReadonlySet<string>,
): ReadonlyMap<string, Uint8Array> => {
  const glbs = new Map<string, Uint8Array>();
  if (!sources?.files.length) return glbs;
  const needed = settlementNeededIds(world, allowedStructures);
  if (needed.size === 0) return glbs;
  const resolved = resolveWorldImportEntries(world, 'structure', needed, sources);
  for (const product of compileWorldImportEntries(resolved, sources.workspace, sources.settings)) {
    if (product.kind === 'structure') {
      glbs.set(
        product.structure.id,
        buildStructureGlbBytes(product.structure, { includeLods: false }),
      );
    }
  }
  return glbs;
};

/** Compiles keyed exterior and optional interior GLBs for settlement structures referenced by a world. */
export const compileWorldSettlementStructureParts = async (
  world: WorldImportOwner & Pick<WorldProduct, 'settlements'>,
  sources?: WorldImportSources,
  allowedStructures?: ReadonlySet<string>,
): Promise<{
  readonly exterior: ReadonlyMap<string, Uint8Array>;
  readonly interior: ReadonlyMap<string, Uint8Array>;
}> => {
  const exterior = new Map<string, Uint8Array>();
  const interior = new Map<string, Uint8Array>();
  if (!sources?.files.length) return { exterior, interior };
  const needed = settlementNeededIds(world, allowedStructures);
  if (needed.size === 0) return { exterior, interior };
  const resolved = resolveWorldImportEntries(world, 'structure', needed, sources);
  for (const product of compileWorldImportEntries(resolved, sources.workspace, sources.settings)) {
    if (product.kind !== 'structure') continue;
    const parts = await exportStructureGlbParts(product.structure, { includeLods: false });
    exterior.set(product.structure.id, parts.exterior);
    if (parts.interior) interior.set(product.structure.id, parts.interior);
  }
  return { exterior, interior };
};

const compileStructureSource = async (
  config: string,
  files: readonly DirectoryFile[],
  settings?: AshfoxSettingsOverride,
  signal?: AbortSignal,
) => {
  if (signal) await yieldToEventLoop();
  assertNotAborted(signal);
  const compiled = compileDirectoryWorkspace(config, files, loadBundledStdLibrary(), settings);
  if (!compiled.ok) throw new Error(compiled.diagnostics.map((d) => d.message).join('; '));
  const products = new Map(
    compiled.products.flatMap((product) =>
      product.kind === 'structure' ? [[product.structure.id, product] as const] : [],
    ),
  );
  const deliveries = new Map<string, Promise<readonly Artifact[]>>();
  return (id: string, path: string): Promise<readonly Artifact[]> => {
    const cached = deliveries.get(id);
    if (cached) return cached;
    const product = products.get(id);
    if (!product) throw new BuildFailure('export.world-structure', path);
    const result = exportStructureGlbParts(product.structure, { includeLods: false }).then(
      (parts): readonly Artifact[] => [
        { path: `structures/${id}.glb`, bytes: parts.exterior },
        ...(parts.interior ? [{ path: `interiors/${id}.glb`, bytes: parts.interior }] : []),
      ],
    );
    deliveries.set(id, result);
    return result;
  };
};

const normalizeEffectiveSettings = (
  settings?: AshfoxSettingsOverride,
): AshfoxSettingsOverride | undefined => {
  const validated = settings ? validateSettingsLayer(settings, 'settings') : undefined;
  return hasSettingsOverride(validated) ? validated : undefined;
};

const importGroupCacheKey = (
  config: string,
  files: readonly DirectoryFile[],
  effectiveSettings?: AshfoxSettingsOverride,
): string =>
  digest(
    json([
      config,
      files.map((f) => [f.path, digest(f.source)]),
      ...(effectiveSettings ? [effectiveSettings] : []),
    ]),
  );

export const runBuildWorldStructureSidecarTask = async (
  task: BuildWorldStructureSidecarTaskInput,
): Promise<BuildWorldSidecarReply> => {
  const deliver = await compileStructureSource(task.configuration, task.files, task.settings);
  const groups = await Promise.all(task.names.map((name) => deliver(name, task.entryPath)));
  return {
    kind: 'build-world-sidecar',
    files: groups.flat().sort((a, b) => compareText(a.path, b.path)),
  };
};

/** Build-scoped promise cache: concurrent worlds join the same effective structure compilation. */
export const createWorldStructureCompiler = (
  signal?: AbortSignal,
  runSidecar?: WorldSidecarTaskRunner,
) => {
  const pending = new Map<string, ReturnType<typeof compileStructureSource>>();
  const pendingSidecars = new Map<string, Promise<readonly Artifact[]>>();
  return async (
    world: WorldImportOwner,
    structureIds: readonly string[],
    sources: WorldImportSources,
  ): Promise<readonly Artifact[]> => {
    assertNotAborted(signal);
    const needed = new Set(structureIds);
    if (needed.size === 0) return [];
    const filesByPath = effectiveImportFiles(sources);
    const entries = collectWorldImportEntries(
      world,
      'structure',
      needed,
      sources.sourcePath,
      filesByPath,
      sources.workspace.packages,
    );
    const effectiveSettings = normalizeEffectiveSettings(sources.settings);
    const grouped = await Promise.all(
      entries.map(async (entry) => {
        const resolved = resolveImportClosure([entry], sources, filesByPath);
        const config = buildWorldImportWorkspace(resolved, sources.workspace);
        const key = importGroupCacheKey(config, resolved.files, effectiveSettings);
        if (runSidecar) {
          const names = [...entry.names].sort(compareText);
          const taskKey = digest(json([key, names]));
          let sidecar = pendingSidecars.get(taskKey);
          if (!sidecar) {
            sidecar = runSidecar(
              {
                kind: 'build-world-structure-sidecar',
                configuration: config,
                files: resolved.files,
                entryPath: entry.path,
                names,
                ...(effectiveSettings ? { settings: effectiveSettings } : {}),
              },
              signal,
            );
            pendingSidecars.set(taskKey, sidecar);
          }
          return [await sidecar];
        }
        let source = pending.get(key);
        if (!source) {
          source = compileStructureSource(config, resolved.files, effectiveSettings, signal);
          pending.set(key, source);
        }
        const deliver = await source;
        return Promise.all(entry.names.map((name) => deliver(name, entry.path)));
      }),
    );
    assertNotAborted(signal);
    return grouped.flat(2).sort((a, b) => compareText(a.path, b.path));
  };
};

const NPC_FILE_SUFFIXES: Readonly<Record<WorldNpcFileKind, string>> = {
  glb: '.glb',
  bat: '.bat.bin',
  batMeta: '.bat.json',
};

const canonicalClips = (clips: readonly string[]): readonly string[] =>
  [...new Set(clips)].sort(compareText);

const deliverNpcSidecars = async (
  model: WorldModelBinding,
  product: NonWorldCompiledProduct,
  buildKey: string,
  requiredClips: readonly string[],
): Promise<readonly Artifact[]> => {
  const archetype = model.id;
  const audited = prepareNonWorldDelivery(product, archetype);
  const delivered = await deliverNonWorldTarget(
    audited,
    { name: archetype, format: 'glb' },
    {
      buildKey,
      ...(requiredClips.length ? { requiredClips } : {}),
    },
  );
  return worldModelFiles(model).map((kind) => {
    const file = delivered.files.find((f) => f.path === `${archetype}${NPC_FILE_SUFFIXES[kind]}`);
    if (!file) {
      throw new BuildFailure('export.world-npc', `Archetype "${archetype}" has no ${kind} output`);
    }
    return { path: worldNpcFile(archetype, kind), bytes: file.bytes };
  });
};

// A workspace compiles all variants together. Select and deliver only requested products.
const compileNpcSource = async (
  config: string,
  files: readonly DirectoryFile[],
  key: string,
  settings?: AshfoxSettingsOverride,
  signal?: AbortSignal,
) => {
  if (signal) await yieldToEventLoop();
  assertNotAborted(signal);
  const compiled = compileDirectoryWorkspace(config, files, loadBundledStdLibrary(), settings);
  if (!compiled.ok) throw new Error(compiled.diagnostics.map((d) => d.message).join('; '));
  const products = new Map(compiled.products.map((product) => [product.entry.entryName, product]));
  const deliveries = new Map<string, Promise<readonly Artifact[]>>();
  return (model: WorldModelBinding, path: string) => {
    const name = model.id;
    const requiredClips = canonicalClips(model.clips);
    const cacheKey = json([name, requiredClips]);
    const cached = deliveries.get(cacheKey);
    if (cached) return cached;
    const product = products.get(name);
    if (product?.kind !== 'model') throw new BuildFailure('export.world-npc', path);
    const result = deliverNpcSidecars(model, product, `sha256:${key}`, requiredClips);
    deliveries.set(cacheKey, result);
    return result;
  };
};

export const runBuildWorldNpcSidecarTask = async (
  task: BuildWorldNpcSidecarTaskInput,
): Promise<BuildWorldSidecarReply> => {
  const deliver = await compileNpcSource(
    task.configuration,
    task.files,
    task.buildKey,
    task.settings,
  );
  const groups = await Promise.all(
    [...task.models]
      .sort((a, b) => compareText(a.id, b.id))
      .map((model) => deliver(model, task.entryPath)),
  );
  return { kind: 'build-world-sidecar', files: groups.flat() };
};

/** Build-scoped promise cache: concurrent worlds join the same effective model compilation. */
export const createWorldNpcCompiler = (
  signal?: AbortSignal,
  runSidecar?: WorldSidecarTaskRunner,
) => {
  const pending = new Map<string, ReturnType<typeof compileNpcSource>>();
  const pendingSidecars = new Map<string, Promise<readonly Artifact[]>>();
  return async (
    world: WorldImportOwner,
    models: readonly WorldModelBinding[],
    sources: WorldImportSources,
  ): Promise<readonly Artifact[]> => {
    assertNotAborted(signal);
    const byId = new Map(models.map((model) => [model.id, model]));
    const needed = new Set(byId.keys());
    if (needed.size === 0) return [];
    const filesByPath = effectiveImportFiles(sources);
    const entries = collectWorldImportEntries(
      world,
      'model',
      needed,
      sources.sourcePath,
      filesByPath,
      sources.workspace.packages,
    );
    const effectiveSettings = normalizeEffectiveSettings(sources.settings);
    const grouped = await Promise.all(
      entries.map(async (entry) => {
        const resolved = resolveImportClosure([entry], sources, filesByPath);
        const config = buildWorldImportWorkspace(resolved, sources.workspace);
        const key = importGroupCacheKey(config, resolved.files, effectiveSettings);
        if (runSidecar) {
          return Promise.all(
            entry.names.map(async (name) => {
              const model = byId.get(name)!;
              const modelKey = json([
                key,
                name,
                canonicalClips(model.clips),
                worldModelFiles(model),
              ]);
              let sidecar = pendingSidecars.get(modelKey);
              if (!sidecar) {
                sidecar = runSidecar(
                  {
                    kind: 'build-world-npc-sidecar',
                    configuration: config,
                    files: resolved.files,
                    buildKey: key,
                    entryPath: entry.path,
                    models: [model],
                    ...(effectiveSettings ? { settings: effectiveSettings } : {}),
                  },
                  signal,
                );
                pendingSidecars.set(modelKey, sidecar);
              }
              return { name, files: await sidecar };
            }),
          );
        }
        let source = pending.get(key);
        if (!source) {
          source = compileNpcSource(config, resolved.files, key, effectiveSettings, signal);
          pending.set(key, source);
        }
        const deliver = await source;
        return Promise.all(
          entry.names.map(async (name) => ({
            name,
            files: await deliver(byId.get(name)!, entry.path),
          })),
        );
      }),
    );
    assertNotAborted(signal);
    return grouped
      .flat()
      .sort((a, b) => compareText(a.name, b.name))
      .flatMap(({ files }) => files);
  };
};

/** Compiles the GLB and BAT sidecars for a single observed world. */
export const compileWorldLifeModels = (
  world: WorldImportOwner & Pick<WorldProduct, 'worldState'>,
  sources: WorldImportSources,
): Promise<readonly Artifact[]> =>
  createWorldNpcCompiler()(world, worldModelBindings(world.worldState.life), sources);
