import { deepFreeze } from '../../immutable';
import {
  DEFAULT_VFX_SCALE_CURVE,
  VFX_KIND,
  VFX_SCHEMA_VERSION,
  type VfxBlendMode,
  type VfxDissolveMode,
  type VfxDissolveSpec,
  type VfxElementSpec,
  type VfxEmitterSpec,
  type VfxPalette,
  type VfxRecipe,
  type VfxTextureKind,
  type VfxTextureSpec,
} from '../../vfx/contract';
import { VFX_PALETTES } from '../../vfx/presets';
import { lowerOutputsStmt, type RawDeclaredOutput } from '../directory/declarations';
import { lowerPreviewFromBlock, type RawDeclaredPreview } from '../directory/previewDecl';
import type {
  AshfoxAssignStmt,
  AshfoxBareStmt,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../program/syntax/blockAst';
import {
  assertClosedChoice,
  collectBlockAssigns,
  parseAshfoxTop,
} from '../program/syntax/blockLowering';
import { extractExportedDesignData, type DesignCheck } from '../program/syntax/designExtract';
import { VfxInputError, type VfxSourceUnit } from './contract';
import { readVfxEmitter, readVfxPrimitive, VFX_BLENDS, VFX_PRIMITIVES } from './emitters';
import {
  asChoice,
  asColor,
  asName,
  asNumber,
  asNumberCurve,
  asPaletteRole,
  asRange,
  asVec3,
  failVfx,
  type VfxParamEnv,
} from './expr';
import { assertVfxKey, readVfxBlock } from './keys';

const TEXTURE_KINDS: readonly VfxTextureKind[] = [
  'slash_streak',
  'radial_flare',
  'starburst',
  'ring_wave',
  'magic_circle',
  'stylized_smoke',
];
const DISSOLVE_MODES: readonly VfxDissolveMode[] = [
  'voronoi',
  'simplex',
  'directional_wipe',
  'radial_noise',
];

const hasPathPaletteColor = (props: ReadonlyMap<string, AshfoxExpr>): boolean =>
  ['core', 'mid', 'edge', 'smoke'].some((k) => props.get(k)?.kind === 'path');

const readPaletteChannel = (
  props: ReadonlyMap<string, AshfoxExpr>,
  key: 'core' | 'mid' | 'edge' | 'smoke',
  stmt: AshfoxNamedBlock,
  file: string,
  env?: VfxParamEnv,
): string => {
  const expr = props.get(key);
  if (!expr) return failVfx(file, stmt.span, `palette channel "${key}"`, 'missing');
  return asColor(expr, file, env);
};

export const readPaletteBlockWithEnv = (
  stmt: AshfoxNamedBlock,
  file: string,
  env?: VfxParamEnv,
): VfxPalette => {
  const { props } = readVfxBlock(stmt.block, file, ['palette']);
  return {
    name: stmt.name ?? 'custom',
    core: readPaletteChannel(props, 'core', stmt, file, env),
    mid: readPaletteChannel(props, 'mid', stmt, file, env),
    edge: readPaletteChannel(props, 'edge', stmt, file, env),
    smoke: readPaletteChannel(props, 'smoke', stmt, file, env),
  };
};

const readPaletteBlock = (stmt: AshfoxNamedBlock, file: string): VfxPalette =>
  readPaletteBlockWithEnv(stmt, file);

const readElementTexture = (
  stmt: AshfoxNamedBlock | undefined,
  blendMode: VfxBlendMode,
  file: string,
  env?: VfxParamEnv,
): VfxTextureSpec => {
  if (!stmt) {
    return { kind: 'slash_streak', width: 64, height: 64, blendMode, seed: 1 };
  }
  const kind = assertClosedChoice(
    stmt.name ?? '',
    TEXTURE_KINDS,
    file,
    stmt.span,
    'texture kind',
    failVfx,
  );
  const { props } = readVfxBlock(stmt.block, file, ['texture']);
  return {
    kind,
    width: props.has('width') ? asNumber(props.get('width')!, file, env) : 64,
    height: props.has('height') ? asNumber(props.get('height')!, file, env) : 64,
    blendMode,
    seed: props.has('seed') ? asNumber(props.get('seed')!, file, env) : 7,
    ...(props.has('posterize') ? { posterize: asNumber(props.get('posterize')!, file, env) } : {}),
    ...(props.has('bristles') ? { bristles: asNumber(props.get('bristles')!, file, env) } : {}),
    ...(props.has('spikes') ? { spikes: asNumber(props.get('spikes')!, file, env) } : {}),
    ...(props.has('runes') ? { runes: asNumber(props.get('runes')!, file, env) } : {}),
    ...(props.has('rings') ? { rings: asNumber(props.get('rings')!, file, env) } : {}),
    ...(props.has('curl_scale')
      ? { curlScale: asNumber(props.get('curl_scale')!, file, env) }
      : {}),
    ...(props.has('tint') ? { tintRole: asPaletteRole(props.get('tint')!, file, env) } : {}),
  };
};

const readElementDissolve = (
  stmt: AshfoxNamedBlock | undefined,
  file: string,
  env?: VfxParamEnv,
): VfxDissolveSpec | undefined => {
  if (!stmt) return undefined;
  const mode = assertClosedChoice(
    stmt.name ?? '',
    DISSOLVE_MODES,
    file,
    stmt.span,
    'dissolve mode',
    failVfx,
  );
  const { props } = readVfxBlock(stmt.block, file, ['dissolve']);
  return {
    mode,
    frames: props.has('frames') ? asNumber(props.get('frames')!, file, env) : 8,
    edgeWidth: props.has('edge_width') ? asNumber(props.get('edge_width')!, file, env) : 0.08,
    edgeGlowRole: props.has('edge_glow')
      ? asPaletteRole(props.get('edge_glow')!, file, env)
      : 'core',
    ...(props.has('seed') ? { seed: asNumber(props.get('seed')!, file, env) } : {}),
    ...(props.has('direction')
      ? { directionDeg: asNumber(props.get('direction')!, file, env) }
      : {}),
  };
};

export const readVfxElement = (
  stmt: AshfoxNamedBlock,
  file: string,
  env?: VfxParamEnv,
): VfxElementSpec => {
  const id = stmt.name ?? failVfx(file, stmt.span, 'element id', 'anonymous');
  const primitive = assertClosedChoice(
    stmt.typeRef ?? '',
    VFX_PRIMITIVES,
    file,
    stmt.span,
    'element primitive',
    failVfx,
  );
  const { props, blocks } = readVfxBlock(
    stmt.block,
    file,
    ['element', primitive],
    ['texture', 'dissolve'],
  );
  const textureBlock = blocks.get('texture');
  const dissolveBlock = blocks.get('dissolve');
  const [startTime, endTime] = props.has('at') ? asRange(props.get('at')!, file, env) : [0, 0.5];
  const blendMode: VfxBlendMode = props.has('blend')
    ? asChoice(props.get('blend')!, VFX_BLENDS, file, env)
    : 'additive';
  const scaleExpr = props.get('scale');
  const alphaExpr = props.get('alpha');
  return {
    id,
    startTime,
    endTime,
    blendMode,
    primitive: readVfxPrimitive(primitive, props, file, env),
    texture: readElementTexture(textureBlock, blendMode, file, env),
    ...(dissolveBlock ? { dissolve: readElementDissolve(dissolveBlock, file, env) } : {}),
    colorRole: props.has('color') ? asPaletteRole(props.get('color')!, file, env) : 'core',
    ...(props.has('position') ? { position: asVec3(props.get('position')!, file, env) } : {}),
    ...(props.has('rotation') ? { rotationDeg: asVec3(props.get('rotation')!, file, env) } : {}),
    ...(props.has('spin') ? { spinDeg: asNumber(props.get('spin')!, file, env) } : {}),
    scaleCurve: scaleExpr ? asNumberCurve(scaleExpr, file, env) : DEFAULT_VFX_SCALE_CURVE,
    ...(alphaExpr ? { alphaCurve: asNumberCurve(alphaExpr, file, env) } : {}),
  };
};

interface CollectedVfx {
  readonly imports: { path: string; alias: string }[];
  readonly outputs: RawDeclaredOutput[];
  readonly previews: RawDeclaredPreview[];
  readonly params: Record<string, AshfoxExpr>;
  readonly designs: Record<string, Record<string, AshfoxExpr>>;
  readonly designChecks: Record<string, readonly DesignCheck[]>;
  readonly palettes: Record<string, VfxPalette>;
  readonly paletteBlocks: Record<string, AshfoxNamedBlock>;
  readonly elementBlocks: Record<string, AshfoxNamedBlock>;
  readonly emitterBlocks: Record<string, AshfoxNamedBlock>;
  readonly recipeBlocks: Record<string, AshfoxNamedBlock>;
  readonly entryElements: AshfoxNamedBlock[];
  readonly entryEmitters: AshfoxNamedBlock[];
  readonly uses: AshfoxBareStmt[];
  readonly props: Map<string, AshfoxExpr>;
}

const collectExportedVfxDecl = (decl: AshfoxNamedBlock, file: string, acc: CollectedVfx): void => {
  if (decl.blockKind === 'design') return;
  if (decl.blockKind === 'palette') {
    const props = collectBlockAssigns(decl.block, file, failVfx, true);
    if (hasPathPaletteColor(props)) {
      acc.paletteBlocks[decl.name ?? 'custom'] = decl;
    } else {
      const pal = readPaletteBlock(decl, file);
      acc.palettes[pal.name] = pal;
    }
    return;
  }
  const id = decl.name ?? failVfx(file, decl.span, `exported ${decl.blockKind} name`, 'anonymous');
  if (decl.blockKind === 'element') acc.elementBlocks[id] = decl;
  else if (decl.blockKind === 'emitter') acc.emitterBlocks[id] = decl;
  else if (decl.blockKind === 'recipe') acc.recipeBlocks[id] = decl;
  else {
    failVfx(file, decl.span, 'exported palette, element, emitter, or recipe', decl.blockKind);
  }
};

const collectNamedVfxStmt = (stmt: AshfoxNamedBlock, file: string, acc: CollectedVfx): void => {
  if (stmt.blockKind === 'preview') acc.previews.push(lowerPreviewFromBlock(stmt, file));
  else if (stmt.blockKind === 'params') {
    for (const [k, v] of collectBlockAssigns(stmt.block, file, failVfx, false)) {
      acc.params[k] = v;
    }
  } else if (stmt.blockKind === 'palette') {
    const props = collectBlockAssigns(stmt.block, file, failVfx, true);
    if (hasPathPaletteColor(props)) {
      acc.paletteBlocks[stmt.name ?? 'custom'] = stmt;
    } else {
      const pal = readPaletteBlock(stmt, file);
      acc.palettes[pal.name] = pal;
    }
  } else if (stmt.blockKind === 'element') acc.entryElements.push(stmt);
  else if (stmt.blockKind === 'emitter') acc.entryEmitters.push(stmt);
  else
    failVfx(file, stmt.span, 'vfx statement', stmt.blockKind, [
      'params',
      'palette',
      'element',
      'emitter',
      'outputs',
      'preview',
    ]);
};

const collectRootAssign = (stmt: AshfoxAssignStmt, file: string, acc: CollectedVfx): void => {
  assertVfxKey(stmt.path, 'root', file, stmt.span);
  if (acc.props.has(stmt.path)) failVfx(file, stmt.span, 'unique key', stmt.path);
  acc.props.set(stmt.path, stmt.value);
};

const collectVfxStatements = (
  statements: readonly AshfoxStatement[],
  file: string,
): CollectedVfx => {
  const acc: CollectedVfx = {
    imports: [],
    outputs: [],
    previews: [],
    params: {},
    designs: {},
    designChecks: {},
    palettes: {},
    paletteBlocks: {},
    elementBlocks: {},
    emitterBlocks: {},
    recipeBlocks: {},
    entryElements: [],
    entryEmitters: [],
    uses: [],
    props: new Map(),
  };
  for (const stmt of statements) {
    const outputs = lowerOutputsStmt(stmt, file);
    if (outputs !== null) acc.outputs.push(...outputs);
    else if (stmt.kind === 'import') acc.imports.push({ path: stmt.path, alias: stmt.alias });
    else if (stmt.kind === 'export') collectExportedVfxDecl(stmt.declaration, file, acc);
    else if (stmt.kind === 'named-block') collectNamedVfxStmt(stmt, file, acc);
    else if (stmt.kind === 'bare' && stmt.stmtKind === 'use') acc.uses.push(stmt);
    else if (stmt.kind === 'assign') collectRootAssign(stmt, file, acc);
    else failVfx(file, stmt.span, 'vfx statement', stmt.kind);
  }
  const { designs: extracted, checks } = extractExportedDesignData(
    statements,
    (design, check, span) =>
      failVfx(file, span, `passing design check "${design}.${check}"`, 'failed'),
  );
  Object.assign(acc.designChecks, checks);
  for (const [designName, fields] of extracted) {
    acc.designs[designName] = Object.fromEntries(fields.entries());
  }
  return acc;
};

const resolveVfxPalette = (
  paletteRef: string | null,
  props: ReadonlyMap<string, AshfoxExpr>,
  palettes: Record<string, VfxPalette>,
  file: string,
): VfxPalette => {
  if (paletteRef !== null) {
    const resolved =
      palettes[paletteRef] ??
      (Object.hasOwn(VFX_PALETTES, paletteRef)
        ? VFX_PALETTES[paletteRef as keyof typeof VFX_PALETTES]
        : undefined);
    if (!resolved) {
      throw new VfxInputError({
        code: 'vfx.palette',
        file,
        ...(props.get('palette') ? { span: props.get('palette')!.span } : {}),
        pointer: 'palette',
        expected: 'declared or preset palette name',
        actual: paletteRef,
      });
    }
    return resolved;
  }
  const inline = Object.values(palettes)[0];
  if (!inline) {
    throw new VfxInputError({
      code: 'vfx.palette',
      file,
      pointer: 'palette',
      expected: 'palette declaration or palette = <name>',
      actual: 'missing',
    });
  }
  return inline;
};

export const buildVfxRecipe = (
  name: string,
  props: ReadonlyMap<string, AshfoxExpr>,
  palette: VfxPalette,
  elements: VfxElementSpec[],
  emitters: VfxEmitterSpec[],
  file: string,
  env?: VfxParamEnv,
): VfxRecipe => ({
  schema: VFX_SCHEMA_VERSION,
  kind: VFX_KIND,
  name,
  durationSeconds: props.has('duration') ? asNumber(props.get('duration')!, file, env) : 0.65,
  fps: props.has('fps') ? asNumber(props.get('fps')!, file, env) : 30,
  loop: props.has('loop')
    ? asChoice(props.get('loop')!, ['once', 'loop'] as const, file, env)
    : 'once',
  palette,
  elements,
  emitters,
});

const needsDirectoryGraph = (acc: CollectedVfx, paletteRef: string | null): boolean =>
  acc.imports.length > 0 ||
  acc.uses.length > 0 ||
  Object.keys(acc.paletteBlocks).length > 0 ||
  (paletteRef !== null && Object.hasOwn(acc.designs, paletteRef)) ||
  acc.entryElements.some((el) => el.typeRef?.includes('.') ?? false) ||
  acc.entryEmitters.some((em) => em.typeRef?.includes('.') ?? false);

export const parseVfxSource = (source: string, file: string): VfxSourceUnit => {
  const top = parseAshfoxTop(
    source,
    file,
    ['vfx', 'module'],
    (span, message) => failVfx(file, span, 'valid ashfox 1 vfx source', message),
    failVfx,
    'vfx or module top block',
  );
  const acc = collectVfxStatements(top.block.statements, file);
  const env: VfxParamEnv = new Map(Object.entries(acc.params));
  const paletteRef = acc.props.has('palette') ? asName(acc.props.get('palette')!, file, env) : null;
  let recipe: VfxRecipe | null = null;
  if (top.kind === 'vfx' && !needsDirectoryGraph(acc, paletteRef)) {
    const elements = acc.entryElements.map((el) => readVfxElement(el, file, env));
    const emitters = acc.entryEmitters.map((em) => readVfxEmitter(em, file, env));
    const palette = resolveVfxPalette(paletteRef, acc.props, acc.palettes, file);
    recipe = buildVfxRecipe(top.name, acc.props, palette, elements, emitters, file, env);
  }
  return deepFreeze({
    kind: top.kind,
    id: top.name,
    imports: acc.imports,
    outputs: acc.outputs,
    previews: acc.previews,
    params: acc.params,
    ...(Object.keys(acc.designs).length > 0 ? { designs: acc.designs } : {}),
    ...(Object.keys(acc.designChecks).length > 0 ? { designChecks: acc.designChecks } : {}),
    palettes: acc.palettes,
    ...(Object.keys(acc.paletteBlocks).length > 0 ? { paletteBlocks: acc.paletteBlocks } : {}),
    elementBlocks: acc.elementBlocks,
    emitterBlocks: acc.emitterBlocks,
    recipeBlocks: acc.recipeBlocks,
    entryElements: acc.entryElements,
    entryEmitters: acc.entryEmitters,
    uses: acc.uses,
    props: Object.fromEntries(acc.props.entries()),
    paletteRef,
    recipe,
  });
};
