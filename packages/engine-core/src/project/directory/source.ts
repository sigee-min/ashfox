import { implicitStdModules } from '../stdlib/resolve';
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
  readonly variantIds?: readonly string[];
}

const parseAnyModule = (source: string, file: string): NativeSourceMetadata | null => {
  for (const attempt of [
    () => parseSpriteSource(source, file),
    () => parseStructureSource(source, file),
    () => parseSoundUnit(source, file),
    () => parseVfxSource(source, file),
  ]) {
    try {
      const unit = attempt();
      if (unit.kind === 'module') {
        return Object.freeze({
          kind: 'module',
          id: unit.id,
          imports: Object.freeze(unit.imports.map((i) => i.path)),
          outputs: Object.freeze([]),
        });
      }
    } catch {
      // Try next grammar variant for module headers.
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
    imports: Object.freeze([
      ...(unit.imports?.map((i) => i.path) ?? []),
      ...(kind === 'world' ? [] : implicitStdModules(kind)),
    ]),
    outputs: Object.freeze([...unit.outputs]) as NativeSourceMetadata['outputs'],
  });

const inspectFixedKind = (
  kind: string | undefined,
  source: string,
  file: string,
): NativeSourceMetadata | null => {
  if (kind === 'sound') {
    const sound = parseSoundUnit(source, file);
    if (sound.kind !== 'sound') throw new Error(`${file}: expected sound declaration`);
    return freezeMeta('sound', sound);
  }
  if (kind === 'sprite') return freezeMeta('sprite', parseSpriteSource(source, file));
  if (kind === 'structure') return freezeMeta('structure', parseStructureSource(source, file));
  if (kind === 'vfx') return freezeMeta('vfx', parseVfxSource(source, file));
  if (kind === 'world') {
    const world = parseWorldSource(source, file);
    return freezeMeta('world', {
      id: world.id,
      imports: worldSourceImports(world),
      outputs: world.outputs,
    });
  }
  return null;
};

export const withModelVariants = (
  base: NativeSourceMetadata,
  unit: AssetSourceUnit,
): NativeSourceMetadata => {
  if (unit.kind !== 'asset') return base;
  const variants = unit.declarations.find((decl) => decl.kind === 'asset')?.variants;
  if (!variants?.length) return base;
  const variantIds = Object.freeze(variants.map((variant) => modelVariantId(unit.id, variant.id)));
  return Object.freeze({ ...base, variantIds });
};

/** Parser-owned source discovery for hosts; never scan import text with regexes. */
export const inspectNativeSource = (source: string, file: string): NativeSourceMetadata => {
  assertWellFormedSourceText(source);
  const kind = lexProgramSource(source).tokens[2]?.value;
  const fixed = inspectFixedKind(kind, source, file);
  if (fixed) return fixed;
  const model = parseAssetSource(source, file);
  if (model.unit && !model.diagnostics.length) {
    const base = freezeMeta(model.unit.kind === 'asset' ? 'model' : 'module', {
      id: model.unit.id,
      imports: model.unit.imports,
      outputs: model.unit.kind === 'asset' ? model.unit.outputs : [],
    });
    return withModelVariants(base, model.unit);
  }
  if (kind === 'module') {
    const mod = parseAnyModule(source, file);
    if (mod) return mod;
  }
  throw parseFailureError(file, model.diagnostics);
};
