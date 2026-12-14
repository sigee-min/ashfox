import { INDEX_PATH, modelDefaults, structureDefaults } from '../stdlib/defaults';
import { implicitStdModules, sourceEdges, isStdLibraryLogicalPath } from '../stdlib/resolve';
import { parseSoundUnit } from '@ashfox/audio-core';
import { type RawDeclaredOutput } from './declarations';
import { parseAssetSource } from '../program/asset/parse';
import type { AssetSourceUnit } from '../program/asset/contract';
import { modelVariantId } from '../program/asset/variants';
import { lexProgramSource } from '../program/syntax/lex';
import { parseSpriteSource } from '../sprite/source';
import { parseStructureSource } from '../structure';
import { parseVfxSource } from '../vfx/source';
import { parseWorldSource, worldSourceImports } from '../world';
import { assertWellFormedSourceText } from '../workspace/path';
import { parseFailureError } from '../source/failure';

export interface NativeSourceMetadata {
  readonly kind: 'model' | 'sprite' | 'sound' | 'structure' | 'vfx' | 'world' | 'module';
  readonly id: string;
  readonly imports: readonly string[];
  readonly outputs: readonly RawDeclaredOutput[];
  readonly needsStructureDesigns?: boolean;
  readonly surfaceImports?: readonly string[];
  readonly structureImports?: readonly string[];
  readonly cameraImports?: readonly string[];
  readonly variantIds?: readonly string[];
}

type Parser<T> = (source: string, file: string) => T;

export interface NativeSourceCache {
  readonly topKinds: Map<string, string | undefined>;
  readonly assetUnits: Map<string, ReturnType<typeof parseAssetSource>>;
  readonly soundUnits: Map<string, ReturnType<typeof parseSoundUnit>>;
  readonly spriteUnits: Map<string, ReturnType<typeof parseSpriteSource>>;
  readonly structureUnits: Map<string, ReturnType<typeof parseStructureSource>>;
  readonly vfxUnits: Map<string, ReturnType<typeof parseVfxSource>>;
  readonly worldUnits: Map<string, ReturnType<typeof parseWorldSource>>;
  readonly readUnit: <T extends object>(
    units: Map<string, T> | undefined,
    parse: Parser<T>,
    source: string,
    file: string,
  ) => T;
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

const moduleReaders = [sprite, structure, sound, vfx] as const;

const parseAnyModule = (input: SourceInput): NativeSourceMetadata | null => {
  for (const attempt of moduleReaders) {
    let unit;
    try {
      unit = attempt(input);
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
    const world = read(input, parseWorldSource, input.cache?.worldUnits);
    return freezeMeta('world', {
      id: world.id,
      imports: worldSourceImports(world),
      outputs: world.outputs,
    });
  }
  return null;
};

const withModelVariants = (
  base: NativeSourceMetadata,
  unit: AssetSourceUnit,
): NativeSourceMetadata => {
  if (unit.kind !== 'asset') return base;
  const variants = unit.declarations.find((decl) => decl.kind === 'asset')?.variants;
  if (!variants?.length) return base;
  const variantIds = Object.freeze(variants.map((variant) => modelVariantId(unit.id, variant.id)));
  return Object.freeze({ ...base, variantIds });
};

// World imports already include the world presets in both projections.
export const inspectLayoutSource = (
  source: string,
  file: string,
  cache?: NativeSourceCache,
): NativeSourceMetadata => {
  assertWellFormedSourceText(source);
  const kind = lexProgramSource(source).tokens[2]?.value;
  cache?.topKinds.set(file, kind);
  const input = { source, file, cache };
  const fixed = inspectFixedKind(kind, input);
  if (fixed) return fixed;
  const model = parseAssetSource(source, file);
  cache?.assetUnits.set(file, model);
  if (model.unit && !model.diagnostics.length) {
    const base = freezeMeta(model.unit.kind === 'asset' ? 'model' : 'module', {
      id: model.unit.id,
      imports: model.unit.imports,
      outputs: model.unit.kind === 'asset' ? model.unit.outputs : [],
    });
    return withModelVariants(base, model.unit);
  }
  const mod = kind === 'module' ? parseAnyModule(input) : null;
  if (mod) return mod;
  throw parseFailureError(file, model.diagnostics);
};

/** Project discovery also follows implicit standard-library dependencies. */
export const inspectNativeSource = (source: string, file: string): NativeSourceMetadata => {
  const meta = inspectLayoutSource(source, file);
  if (file === INDEX_PATH)
    return Object.freeze({
      ...meta,
      cameraImports: modelDefaults(source),
      structureImports: structureDefaults(source),
    });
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
