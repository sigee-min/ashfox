import { parseSoundUnit } from '@ashfox/audio-core';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { type NativeSourceMetadata } from '../../project/directory/source';
import { validateLayoutFiles, validateLayoutGraph } from '../../project/directory/canonicalLayout';
import { parseAssetSource } from '../../project/program/asset/parse';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { parseSpriteSource } from '../../project/sprite/source';
import { parseStructureSource } from '../../project/structure';
import { parseVfxSource } from '../../project/vfx/source';
import { parseWorldSource, worldSourceImports } from '../../project/world';
import { assertWellFormedSourceText } from '../../project/workspace/path';
import { parseFailureError } from '../../project/source/failure';
import type { DirectoryWorkspaceCache } from './cache';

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
  if (kind === 'structure') {
    const structure = parseStructureSource(source, filePath);
    cache?.structureUnits.set(filePath, structure);
    return freezeUnitMeta('structure', structure);
  }
  if (kind === 'vfx') return freezeUnitMeta('vfx', parseVfxSource(source, filePath));
  if (kind === 'world') {
    const world = parseWorldSource(source, filePath);
    return freezeUnitMeta('world', {
      id: world.id,
      imports: worldSourceImports(world),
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

/** Enforces canonical boilerplate directory layout at compile time for multi-asset workspaces. */
export const validateCanonicalLayout = (
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPaths: readonly string[],
  cache?: DirectoryWorkspaceCache,
): void => {
  if (config.name === 'standalone') return;
  const inspected = new Map<string, NativeSourceMetadata>();
  const fileViolation = validateLayoutFiles(filesByPath, (file, path) => {
    const meta = inspectCachedSource(file.source, path, cache);
    inspected.set(path, meta);
    return meta;
  });
  const violation = fileViolation ?? validateLayoutGraph(inspected, entryPaths);
  if (violation) throw new Error(`${violation.path}: ${violation.code}: ${violation.message}`);
};
