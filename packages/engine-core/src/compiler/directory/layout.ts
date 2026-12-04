import { parseSoundUnit } from '@ashfox/audio-core';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { type NativeSourceMetadata } from '../../project/directory/source';
import {
  entryBucketViolation,
  moduleOnlyViolation,
  sharedModuleViolation,
  sourceRootViolation,
  type CanonicalLayoutViolation,
} from '../../project/directory/canonicalLayout';
import { parseAssetSource } from '../../project/program/asset/parse';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { parseSpriteSource } from '../../project/sprite/source';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { parseStructureSource } from '../../project/structure';
import { parseVfxSource } from '../../project/vfx/source';
import { parseWorldSource } from '../../project/world';
import { assertWellFormedSourceText } from '../../project/workspace/path';
import { parseFailureError } from '../../project/source/failure';
import type { DirectoryWorkspaceCache } from './cache';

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
  if (kind === 'world') {
    const world = parseWorldSource(source, filePath);
    return freezeUnitMeta('world', {
      id: world.id,
      imports: world.structureImports,
      outputs: world.outputs,
    });
  }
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
  throw parseFailureError(filePath, model.diagnostics);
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
    if (meta.kind === 'world') continue;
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

const throwLayoutViolation = (violation: CanonicalLayoutViolation | null): void => {
  if (violation) throw new Error(`${violation.path}: ${violation.code}: ${violation.message}`);
};

const inspectWorkspaceFiles = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  cache?: DirectoryWorkspaceCache,
): InspectedMap => {
  const inspected = new Map<string, NativeSourceMetadata>();
  for (const [filePath, file] of filesByPath) {
    throwLayoutViolation(sourceRootViolation(filePath));
    const meta = inspectCachedSource(file.source, filePath, cache);
    inspected.set(filePath, meta);
    throwLayoutViolation(moduleOnlyViolation(filePath, meta.kind));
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
    throwLayoutViolation(entryBucketViolation(entryPath, meta.kind));
    collectEntryModuleDeps(entryPath, inspected, importersByModule);
  }
  for (const [modPath, owners] of importersByModule) {
    throwLayoutViolation(sharedModuleViolation(modPath, owners.size));
  }
};
