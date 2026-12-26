import { defaultImportsByKind, INDEX_PATH } from '../stdlib/defaults';
import { implicitStdModules, sourceEdges, isStdLibraryLogicalPath } from '../stdlib/resolve';
import { parseSoundUnit } from '@ashfox/audio-core';
import type { ClosureMetadata } from './closure';
import { type RawDeclaredOutput } from './declarations';
import { parseAssetSource } from '../program/asset/parse';
import { parseAshfoxProgram } from '../program/syntax/blockParser';
import { programTopKind } from '../program/syntax/lex';
import { lowerSpriteSource, parseSpriteSource } from '../sprite/source';
import { lowerStructureSource, parseStructureSource } from '../structure/parse';
import { lowerVfxSource, parseVfxSource } from '../vfx/source';
import { parseWorldIntent, readWorldPackImports } from '../world/intent';
import { assertWellFormedSourceText } from '../workspace/path';
import { parseFailureError } from '../source/failure';

export interface NativeSourceMetadata extends ClosureMetadata {
  readonly outputs: readonly RawDeclaredOutput[];
}

type Parser<T> = (source: string, file: string) => T;

export interface NativeSourceCache {
  readonly topKinds: Map<string, string | undefined>;
  readonly assetUnits: Map<string, ReturnType<typeof parseAssetSource>>;
  readonly soundUnits: Map<string, ReturnType<typeof parseSoundUnit>>;
  readonly spriteUnits: Map<string, ReturnType<typeof parseSpriteSource>>;
  readonly structureUnits: Map<string, ReturnType<typeof parseStructureSource>>;
  readonly vfxUnits: Map<string, ReturnType<typeof parseVfxSource>>;
  readonly readUnit: <T extends object>(
    units: Map<string, T> | undefined,
    parse: Parser<T>,
    source: string,
    file: string,
  ) => T;
  readonly readTopKind: (
    filePath: string,
    source: string,
    topKinds?: Map<string, string | undefined>,
  ) => string | undefined;
}

interface SourceInput {
  readonly source: string;
  readonly file: string;
  readonly cache?: NativeSourceCache;
}

const read = <T extends object>(
  { source, file, cache }: SourceInput,
  parse: Parser<T>,
  units: Map<string, T> | undefined,
): T => (cache ? cache.readUnit(units, parse, source, file) : parse(source, file));

const sprite = (input: SourceInput) => read(input, parseSpriteSource, input.cache?.spriteUnits);
const structure = (input: SourceInput) =>
  read(input, parseStructureSource, input.cache?.structureUnits);
const sound = (input: SourceInput) => read(input, parseSoundUnit, input.cache?.soundUnits);
const vfx = (input: SourceInput) => read(input, parseVfxSource, input.cache?.vfxUnits);

const parsePackModule = ({ source, file }: SourceInput): NativeSourceMetadata | null => {
  const pack = readWorldPackImports(source, file);
  if (!pack) return null;
  if (pack.diagnostics.length) throw parseFailureError(file, pack.diagnostics);
  const imports = pack.imports.map((path) => ({ path }));
  return freezeMeta('module', { id: pack.id, imports, outputs: [] });
};

const parseAnyModule = (input: SourceInput): NativeSourceMetadata | null => {
  const { source, file, cache } = input;
  const parsed = parseAshfoxProgram(source, file);
  const top =
    !parsed.diagnostics.length && parsed.file?.top.kind === 'module'
      ? { ...parsed.file.top, kind: 'module' as const }
      : undefined;
  if (
    top?.block.statements.some((stmt) =>
      ['impact', 'layer', 'response', 'budget'].includes(
        stmt.kind === 'export'
          ? stmt.declaration.blockKind
          : stmt.kind === 'named-block'
            ? stmt.blockKind
            : '',
      ),
    )
  ) {
    return freezeMeta('module', {
      id: top.name,
      imports: top.block.statements.filter((s) => s.kind === 'import'),
      outputs: [],
    });
  }
  const readers = top
    ? [
        () => read(input, () => lowerSpriteSource(source, file, top), cache?.spriteUnits),
        () => read(input, () => lowerStructureSource(source, file, top), cache?.structureUnits),
        () => sound(input),
        () => read(input, () => lowerVfxSource(file, top), cache?.vfxUnits),
      ]
    : [() => sound(input)];
  for (const attempt of readers) {
    let unit;
    try {
      unit = attempt();
    } catch {
      // A module header alone does not identify its grammar.
      continue;
    }
    if (unit.kind === 'module') {
      return freezeMeta('module', { id: unit.id, imports: unit.imports, outputs: [] });
    }
  }
  return null;
};

type UnitWithMeta = {
  id: string;
  imports?: readonly { path: string }[];
  outputs: NativeSourceMetadata['outputs'];
};

const freezeMeta = (kind: NativeSourceMetadata['kind'], unit: UnitWithMeta): NativeSourceMetadata =>
  Object.freeze({
    kind,
    id: unit.id,
    imports: Object.freeze(unit.imports?.map((i) => i.path) ?? []),
    outputs: Object.freeze([...unit.outputs]) as NativeSourceMetadata['outputs'],
  });

const inspectFixedKind = (
  kind: string | undefined,
  input: SourceInput,
): NativeSourceMetadata | null => {
  if (kind === 'sound') {
    const unit = sound(input);
    if (unit.kind !== 'sound') throw new Error(`${input.file}: expected sound declaration`);
    return freezeMeta('sound', unit);
  }
  if (kind === 'sprite') return freezeMeta('sprite', sprite(input));
  if (kind === 'structure') return freezeMeta('structure', structure(input));
  if (kind === 'vfx') return freezeMeta('vfx', vfx(input));
  if (kind === 'world') {
    const { draft, diagnostics } = parseWorldIntent(input.source, input.file);
    if (!draft || diagnostics.length) throw parseFailureError(input.file, diagnostics);
    const implicit = implicitStdModules('world').map((path) => ({ path }));
    const imports = [...draft.imports, ...implicit];
    return freezeMeta('world', { id: draft.name, imports, outputs: [] });
  }
  return null;
};

// World imports already include the world presets in both projections.
export const inspectLayoutSource = (
  source: string,
  file: string,
  cache?: NativeSourceCache,
): NativeSourceMetadata => {
  assertWellFormedSourceText(source);
  const kind = cache ? cache.readTopKind(file, source, cache.topKinds) : programTopKind(source);
  const input = { source, file, cache };
  const fixed = inspectFixedKind(kind, input);
  if (fixed) return fixed;
  const model = read(input, parseAssetSource, cache?.assetUnits);
  if (model.unit && !model.diagnostics.length) {
    return freezeMeta(model.unit.kind === 'asset' ? 'model' : 'module', {
      id: model.unit.id,
      imports: model.unit.imports,
      outputs: model.unit.kind === 'asset' ? model.unit.outputs : [],
    });
  }
  const mod = kind === 'module' ? (parsePackModule(input) ?? parseAnyModule(input)) : null;
  if (mod) return mod;
  throw parseFailureError(file, model.diagnostics);
};

/** Project discovery also follows implicit standard-library dependencies. */
export const inspectNativeSource = (
  source: string,
  file: string,
  cache?: NativeSourceCache,
): NativeSourceMetadata => {
  const meta = inspectLayoutSource(source, file, cache);
  if (file === INDEX_PATH)
    return Object.freeze({ ...meta, defaultImports: defaultImportsByKind(source) });
  if (meta.kind === 'module' && isStdLibraryLogicalPath(file)) {
    const { surfaceImports } = sourceEdges(source);
    if (surfaceImports) return Object.freeze({ ...meta, surfaceImports });
  }
  if (meta.kind === 'world') return meta;
  const implicit = implicitStdModules(meta.kind);
  if (!implicit.length) return meta;
  return Object.freeze({
    ...meta,
    ...(meta.kind === 'structure' && sourceEdges(source).needsStructureDesigns
      ? { needsStructureDesigns: true }
      : {}),
    imports: Object.freeze([...meta.imports, ...implicit]),
  });
};
