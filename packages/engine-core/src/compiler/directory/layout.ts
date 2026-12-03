import { parseSoundUnit } from '@ashfox/audio-core';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { type NativeSourceMetadata } from '../../project/directory/source';
import type { DeclaredAssetKind } from '../../project/directory/previewDecl';
import { parseAssetSource } from '../../project/program/asset/parse';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { parseSpriteSource } from '../../project/sprite/source';
import { isStdLibraryLogicalPath, resolveImportPath } from '../../project/stdlib/resolve';
import { parseStructureSource } from '../../project/structure';
import { parseVfxSource } from '../../project/vfx/source';
import { parseWorldSource } from '../../project/world';
import { assertWellFormedSourceText } from '../../project/workspace/path';
import type { DirectoryWorkspaceCache } from './cache';

const CANONICAL_PREFIXES = [
  'assets/models/',
  'assets/sprites/',
  'assets/sounds/',
  'assets/structures/',
  'assets/vfx/',
  'assets/worlds/',
  'assets/module/',
] as const;

const BUCKET_BY_KIND: Readonly<Record<DeclaredAssetKind, string>> = {
  model: 'assets/models/',
  sprite: 'assets/sprites/',
  sound: 'assets/sounds/',
  structure: 'assets/structures/',
  vfx: 'assets/vfx/',
  world: 'assets/worlds/',
};

const isUnder = (filePath: string, prefix: string): boolean => filePath.startsWith(prefix);

type InspectedMap = ReadonlyMap<string, NativeSourceMetadata>;

const toModuleMeta = (
  id: string,
  imports: readonly { readonly path: string }[],
): NativeSourceMetadata =>
  Object.freeze({
    kind: 'module',
    id,
    imports: Object.freeze(imports.map((i) => i.path)),
    outputs: Object.freeze([]),
  });

const tryParseModule = <
  T extends {
    readonly kind: string;
    readonly id: string;
    readonly imports: readonly { readonly path: string }[];
  },
>(
  parse: () => T,
  onModule?: (unit: T) => void,
): NativeSourceMetadata | null => {
  try {
    const unit = parse();
    if (unit.kind !== 'module') return null;
    onModule?.(unit);
    return toModuleMeta(unit.id, unit.imports);
  } catch {
    return null;
  }
};

const parseModuleMetadata = (
  source: string,
  filePath: string,
  cache?: DirectoryWorkspaceCache,
): NativeSourceMetadata | null =>
  tryParseModule(
    () => parseSpriteSource(source, filePath),
    (sp) => cache?.spriteUnits.set(filePath, sp),
  ) ??
  tryParseModule(
    () => parseStructureSource(source, filePath),
    (st) => cache?.structureUnits.set(filePath, st),
  ) ??
  tryParseModule(() => parseSoundUnit(source, filePath)) ??
  tryParseModule(() => parseVfxSource(source, filePath));

const freezeUnitMeta = (
  kind: NativeSourceMetadata['kind'],
  unit: {
    id: string;
    imports?: readonly { path: string }[];
    outputs: NativeSourceMetadata['outputs'];
  },
): NativeSourceMetadata =>
  Object.freeze({
    kind,
    id: unit.id,
    imports: Object.freeze(unit.imports?.map((i) => i.path) ?? []),
    outputs: Object.freeze([...unit.outputs]) as NativeSourceMetadata['outputs'],
  });

const inspectKnownUnit = (
  source: string,
  filePath: string,
  kind: string | undefined,
  cache?: DirectoryWorkspaceCache,
): NativeSourceMetadata | null => {
  if (kind === 'sound') {
    const sound = parseSoundUnit(source, filePath);
    if (sound.kind !== 'sound') throw new Error(`${filePath}: expected sound declaration`);
    return freezeUnitMeta('sound', sound);
  }
  if (kind === 'sprite') {
    const sprite = parseSpriteSource(source, filePath);
    cache?.spriteUnits.set(filePath, sprite);
    return freezeUnitMeta('sprite', sprite);
  }
  if (kind === 'structure' || kind === 'compound') {
    const structure = parseStructureSource(source, filePath);
    cache?.structureUnits.set(filePath, structure);
    return freezeUnitMeta('structure', structure);
  }
  if (kind === 'vfx') return freezeUnitMeta('vfx', parseVfxSource(source, filePath));
  if (kind === 'world') return freezeUnitMeta('world', parseWorldSource(source, filePath));
  return null;
};

const inspectUnitMetadata = (
  source: string,
  filePath: string,
  kind: string | undefined,
  cache?: DirectoryWorkspaceCache,
): NativeSourceMetadata => {
  const known = inspectKnownUnit(source, filePath, kind, cache);
  if (known) return known;
  const model = parseAssetSource(source, filePath);
  cache?.assetUnits.set(filePath, model);
  if (model.unit && !model.diagnostics.length) {
    return freezeUnitMeta(model.unit.kind === 'asset' ? 'model' : 'module', {
      id: model.unit.id,
      imports: model.unit.imports,
      outputs: model.unit.kind === 'asset' ? model.unit.outputs : [],
    });
  }
  const mod = kind === 'module' ? parseModuleMetadata(source, filePath, cache) : null;
  if (mod) return mod;
  throw new Error(JSON.stringify(model.diagnostics));
};

const inspectCachedSource = (
  source: string,
  filePath: string,
  cache?: DirectoryWorkspaceCache,
): NativeSourceMetadata => {
  const cached = cache?.inspected.get(filePath);
  if (cached) return cached;
  assertWellFormedSourceText(source);
  const kind = lexProgramSource(source).tokens[2]?.value;
  cache?.topKinds.set(filePath, kind);
  const meta = inspectUnitMetadata(source, filePath, kind, cache);
  cache?.inspected.set(filePath, meta);
  return meta;
};

const recordImportDep = (
  entryPath: string,
  target: string | null,
  seen: Set<string>,
  queue: string[],
  inspected: InspectedMap,
  importersByModule: Map<string, Set<string>>,
): void => {
  if (!target || seen.has(target)) return;
  seen.add(target);
  const targetMeta = inspected.get(target);
  if (!targetMeta) return;
  if (targetMeta.kind === 'module') {
    const owners = importersByModule.get(target) ?? new Set<string>();
    owners.add(entryPath);
    importersByModule.set(target, owners);
  }
  queue.push(target);
};

const collectEntryModuleDeps = (
  entryPath: string,
  inspected: InspectedMap,
  importersByModule: Map<string, Set<string>>,
): void => {
  const queue = [entryPath];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const meta = inspected.get(cur);
    if (!meta) continue;
    for (const spec of meta.imports) {
      recordImportDep(
        entryPath,
        resolveImportPath(cur, spec),
        seen,
        queue,
        inspected,
        importersByModule,
      );
    }
  }
};

const inspectWorkspaceFiles = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  cache?: DirectoryWorkspaceCache,
): InspectedMap => {
  const inspected = new Map<string, NativeSourceMetadata>();
  for (const [filePath, file] of filesByPath) {
    const isStd = isStdLibraryLogicalPath(filePath);
    if (!isStd && !CANONICAL_PREFIXES.some((prefix) => isUnder(filePath, prefix))) {
      throw new Error(
        `${filePath}: layout.root: Source files must live under assets/{models,sprites,sounds,structures,module}/`,
      );
    }
    const meta = inspectCachedSource(file.source, filePath, cache);
    inspected.set(filePath, meta);
    if ((isUnder(filePath, 'assets/module/') || isStd) && meta.kind !== 'module') {
      throw new Error(
        `${filePath}: layout.module-only: Only module units are allowed under assets/module/ or library/std/`,
      );
    }
  }
  return inspected;
};

/** Enforces canonical boilerplate directory layout at compile time for multi-asset workspaces. */
export const validateCanonicalLayout = (
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPaths: readonly string[],
  cache?: DirectoryWorkspaceCache,
): void => {
  if (config.name === 'standalone') return;
  const inspected = inspectWorkspaceFiles(filesByPath, cache);
  const importersByModule = new Map<string, Set<string>>();
  for (const entryPath of new Set(entryPaths)) {
    const meta = inspected.get(entryPath);
    if (!meta || meta.kind === 'module') continue;
    const expectedBucket = BUCKET_BY_KIND[meta.kind];
    if (!isUnder(entryPath, expectedBucket)) {
      throw new Error(
        `${entryPath}: layout.kind-mismatch: ${meta.kind} entry must live under ${expectedBucket}`,
      );
    }
    collectEntryModuleDeps(entryPath, inspected, importersByModule);
  }
  for (const [modPath, owners] of importersByModule) {
    if (
      owners.size >= 2 &&
      !isUnder(modPath, 'assets/module/') &&
      !isStdLibraryLogicalPath(modPath)
    ) {
      throw new Error(
        `${modPath}: layout.shared-in-module: Shared module imported by ${owners.size} entries must live under assets/module/`,
      );
    }
  }
};
