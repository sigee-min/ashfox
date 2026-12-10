import * as path from 'node:path';
import {
  buildStructureGlbBytes,
  compileDirectoryWorkspace,
  inspectNativeSource,
  isStdLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  joinPackagePath,
  mergeVirtualLibraryFiles,
  resolveWorkspaceImport,
  sliceWorkspace,
  worldNpcFile,
  type DirectoryFile,
  type DirectoryWorkspace,
  type WorldNpcFileKind,
  type WorldProduct,
} from '@ashfox/engine-core';
import { BuildFailure, type Artifact } from '../bundle/contract';
import type { CompiledProduct } from '../bundle/delivery/contract';
import { deliverProductTarget } from '../bundle/delivery/registry';
import { digest, json } from '../shared/digest';
import { loadBundledStdLibrary } from './stdlib';

type WorldImportKind = 'structure' | 'model';
type WorldImportOwner = {
  readonly source: Pick<WorldProduct['source'], 'id' | 'entryImports'>;
};
type ImportEntry = { readonly name: string; readonly path: string };

/** A world's source files and the workspace its imports and their package imports resolve in. */
export interface WorldImportSources {
  readonly sourcePath: string;
  readonly files: readonly DirectoryFile[];
  readonly workspace: DirectoryWorkspace;
}

interface WorldImportEntries {
  readonly entries: readonly ImportEntry[];
  /** Import-reachable workspace files of the entries, without std. */
  readonly reachable: ReadonlySet<string>;
  readonly files: readonly DirectoryFile[];
}

/** World imports of `kind` whose unit id is needed, each id taken from its first import. */
const collectWorldImportEntries = (
  world: WorldImportOwner,
  kind: WorldImportKind,
  needed: ReadonlySet<string>,
  ownerDir: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): ImportEntry[] => {
  const entries: ImportEntry[] = [];
  for (const imp of world.source.entryImports) {
    if (imp.kind !== kind) continue;
    const resolved = path.posix.normalize(path.posix.join(ownerDir, imp.path));
    const file = filesByPath.get(resolved);
    if (!file || entries.some((e) => e.path === resolved)) continue;
    const unit = inspectNativeSource(file.source, resolved);
    if (unit.kind !== kind || !needed.has(unit.id) || entries.some((e) => e.name === unit.id)) {
      continue;
    }
    entries.push({ name: unit.id, path: resolved });
  }
  return entries;
};

/** Workspace files `entryPaths` reach through relative and package imports; std is merged later. */
const collectImportClosure = (
  entryPaths: readonly string[],
  sources: WorldImportSources,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): Set<string> => {
  const seen = new Set<string>();
  const queue = [...entryPaths];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const file = cur === sources.sourcePath || seen.has(cur) ? undefined : filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    for (const spec of inspectNativeSource(file.source, cur).imports) {
      if (isVirtualLibrarySpecifier(spec)) continue;
      const target = resolveWorkspaceImport(sources.workspace.packages, cur, spec, true);
      if (target) queue.push(target);
    }
  }
  return seen;
};

const withBundledStd = (
  paths: Iterable<string>,
  sources: WorldImportSources,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): readonly DirectoryFile[] =>
  mergeVirtualLibraryFiles(
    [
      ...[...paths].map((p) => filesByPath.get(p)!),
      ...sources.files.filter((f) => isStdLibraryLogicalPath(f.path)),
    ],
    loadBundledStdLibrary(),
    (p, s) => ({ path: p, source: s }),
  );

const IMPORT_NEEDS: Readonly<Record<WorldImportKind, string>> = {
  structure: 'settlements place structure',
  model: 'residents need archetype',
};

/** Fails closed naming the world and every needed id no import of `kind` provides. */
const assertImportsProvided = (
  world: WorldImportOwner,
  kind: WorldImportKind,
  needed: ReadonlySet<string>,
  entries: readonly ImportEntry[],
): void => {
  const missing = [...needed].filter((id) => !entries.some((e) => e.name === id));
  if (missing.length === 0) return;
  const names = missing.map((id) => `"${id}"`).join(', ');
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
  const filesByPath = new Map(sources.files.map((f) => [f.path, f]));
  const ownerDir = path.posix.dirname(sources.sourcePath);
  const entries = collectWorldImportEntries(world, kind, needed, ownerDir, filesByPath);
  assertImportsProvided(world, kind, needed, entries);
  const reachable = collectImportClosure(
    entries.map((e) => e.path),
    sources,
    filesByPath,
  );
  return { entries, reachable, files: withBundledStd(reachable, sources, filesByPath) };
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
  const owners = new Map(entries.map((e) => [e.path, packageOf(workspace.packages, e.path).name]));
  const packagesOverride = workspace.packages.map((p) => ({
    ...p,
    manifest: {
      ...p.manifest,
      entries: entries
        .filter((e) => owners.get(e.path) === p.name)
        .map((e) => ({ name: e.name, path: p.root ? e.path.slice(p.root.length + 1) : e.path })),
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
): readonly CompiledProduct[] => {
  if (resolved.entries.length === 0) return [];
  const configJson = buildWorldImportWorkspace(resolved, workspace);
  const compiled = compileDirectoryWorkspace(configJson, resolved.files, loadBundledStdLibrary());
  if (!compiled.ok) throw new Error(compiled.diagnostics.map((d) => d.message).join('; '));
  return compiled.products;
};

/** Compiles settlement structure GLBs referenced by a world product from source files. */
export const compileWorldSettlementStructures = (
  world: WorldImportOwner & Pick<WorldProduct, 'settlements'>,
  sources?: WorldImportSources,
  allowedStructures?: ReadonlySet<string>,
): ReadonlyMap<string, Uint8Array> => {
  const glbs = new Map<string, Uint8Array>();
  if (!sources?.files.length) return glbs;
  const needed = new Set(
    world.settlements
      .flatMap((s) => s.placements.map((p) => p.structure))
      .filter((id) => !allowedStructures || allowedStructures.has(id)),
  );
  if (needed.size === 0) return glbs;
  const resolved = resolveWorldImportEntries(world, 'structure', needed, sources);
  for (const product of compileWorldImportEntries(resolved, sources.workspace)) {
    if (product.kind === 'structure') {
      glbs.set(
        product.structure.id,
        buildStructureGlbBytes(product.structure, { includeLods: false }),
      );
    }
  }
  return glbs;
};

const NPC_FILE_SUFFIXES: Readonly<Record<WorldNpcFileKind, string>> = {
  glb: '.glb',
  bat: '.bat.bin',
  batMeta: '.bat.json',
};

/** Archetype sidecars keyed by the archetype's compiled source closure: one compile per build. */
const npcSidecarCache = new Map<string, readonly Artifact[]>();

const deliverNpcSidecars = async (
  archetype: string,
  product: CompiledProduct,
  buildKey: string,
): Promise<readonly Artifact[]> => {
  const delivered = await deliverProductTarget({ name: archetype, format: 'glb' }, product, {
    buildKey,
  });
  return (Object.keys(NPC_FILE_SUFFIXES) as WorldNpcFileKind[]).map((kind) => {
    const file = delivered.files.find((f) => f.path === `${archetype}${NPC_FILE_SUFFIXES[kind]}`);
    if (!file) {
      throw new BuildFailure('export.world-npc', `Archetype "${archetype}" has no ${kind} output`);
    }
    return { path: worldNpcFile(archetype, kind), bytes: file.bytes };
  });
};

/**
 * Compiles the `npcs/` GLB and BAT sidecars of every resident archetype a world needs from the
 * world's `model` imports. Fails closed naming the archetype and world when no import provides it.
 */
export const compileWorldLifeModels = async (
  world: WorldImportOwner & Pick<WorldProduct, 'worldState'>,
  sources: WorldImportSources,
): Promise<readonly Artifact[]> => {
  const needed = new Set<string>(world.worldState.life?.archetypes ?? []);
  if (needed.size === 0) return [];
  const resolved = resolveWorldImportEntries(world, 'model', needed, sources);
  const filesByPath = new Map(sources.files.map((f) => [f.path, f]));
  const keyOf = (entryPath: string): string => {
    const owned = collectImportClosure([entryPath], sources, filesByPath);
    const closure = withBundledStd(owned, sources, filesByPath);
    return digest(json(closure.map((f) => [f.path, digest(f.source)]).sort()));
  };
  const keys = new Map(resolved.entries.map((e) => [e.name, `${e.name}:${keyOf(e.path)}`]));
  const pending = resolved.entries.filter((e) => !npcSidecarCache.has(keys.get(e.name)!));
  const products = compileWorldImportEntries({ ...resolved, entries: pending }, sources.workspace);
  for (const product of products) {
    if (product.kind !== 'model') continue;
    const name = product.entry.entryName;
    const key = keys.get(name)!;
    npcSidecarCache.set(key, await deliverNpcSidecars(name, product, `sha256:${key}`));
  }
  return resolved.entries.flatMap((e) => npcSidecarCache.get(keys.get(e.name)!)!);
};
