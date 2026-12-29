import { SourceFailureError } from '../source/failure';
import type { SourceImport } from '../program/syntax/blockAst';
import { deepFreeze } from '../../immutable';
import {
  VFX_KIND,
  VFX_SCHEMA_VERSION,
  type VfxBlendMode,
  type VfxElementSpec,
  type VfxEmitterSpec,
  type VfxPalette,
  type VfxRecipe,
} from '../../vfx/contract';
import { lowerOutputsStmt, type RawDeclaredOutput } from '../directory/declarations';
import { lowerPreviewFromBlock, type RawDeclaredPreview } from '../directory/previewDecl';
import type {
  AshfoxAssignStmt,
  AshfoxTopDecl,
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
import type { SourceSpan } from '../source/contract';
import { VfxInputError, type VfxSourceUnit } from './contract';
import { readVfxEmitter, readVfxPrimitive, VFX_PRIMITIVES } from './emitters';
import { asChoice, asColor, asName, failVfx, readVfxProps, type VfxParamEnv } from './expr';
import { VFX_BLENDS, VFX_FIELD_SPECS } from './schema';
import {
  readVfxAssignments,
  readDissolveMode,
  readVfxBlock,
  type VfxDeclaration,
} from './declarations';
import { readLayerTexture, readVfxTextureBody, type VfxTextureLookup } from './texture';

const PALETTE_ROLES = ['core', 'mid', 'edge', 'smoke'] as const;

const hasPathPaletteColor = (props: ReadonlyMap<string, AshfoxExpr>): boolean =>
  PALETTE_ROLES.some((k) => props.get(k)?.kind === 'path');

export const readPaletteBlockWithEnv = (
  stmt: AshfoxNamedBlock,
  file: string,
  env?: VfxParamEnv,
): VfxPalette => {
  const { props } = readVfxBlock(stmt.block, file, ['palette']);
  const colors = Object.fromEntries(
    PALETTE_ROLES.map((key) => [
      key,
      asColor(
        props.get(key) ?? failVfx(file, stmt.span, `palette channel "${key}"`, 'missing'),
        file,
        env,
      ),
    ]),
  );
  return { name: stmt.name ?? 'custom', ...colors } as VfxPalette;
};

/** `null` when the texture lookup deferred the element to the workspace compile. */
export const readVfxElement = (
  stmt: VfxDeclaration,
  file: string,
  textures: VfxTextureLookup,
  env?: VfxParamEnv,
): VfxElementSpec | null => {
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
  const dissolveBlock = blocks.get('dissolve')?.at(-1);
  const blend = props.get('blend');
  const blendMode: VfxBlendMode = blend ? asChoice(blend, VFX_BLENDS, file, env) : 'additive';
  const texture = readLayerTexture(
    primitive,
    blocks.get('texture') ?? [],
    blendMode,
    { stmt, file },
    { env, textures },
  );
  const dissolve = dissolveBlock && {
    mode: readDissolveMode(dissolveBlock.stmt, dissolveBlock.file),
    ...readVfxProps(
      readVfxBlock(dissolveBlock.stmt.block, dissolveBlock.file, ['dissolve']).props,
      VFX_FIELD_SPECS.dissolve,
      dissolveBlock.file,
      env,
    ),
  };
  const element = {
    id,
    ...readVfxProps(props, VFX_FIELD_SPECS.element, file, env),
    primitive: readVfxPrimitive(primitive, props, file, env),
    ...(dissolve ? { dissolve } : {}),
  } as VfxElementSpec;
  return texture && { ...element, texture };
};

interface CollectedVfx {
  readonly imports: SourceImport[];
  readonly outputs: RawDeclaredOutput[];
  readonly previews: RawDeclaredPreview[];
  readonly params: Map<string, AshfoxExpr>;
  readonly designs: Record<string, Record<string, AshfoxExpr>>;
  readonly designChecks: Record<string, readonly DesignCheck[]>;
  readonly palettes: Map<string, VfxPalette>;
  readonly paletteBlocks: Map<string, AshfoxNamedBlock>;
  readonly elementBlocks: Map<string, AshfoxNamedBlock>;
  readonly emitterBlocks: Map<string, AshfoxNamedBlock>;
  readonly recipeBlocks: Map<string, AshfoxNamedBlock>;
  readonly textureBlocks: Map<string, AshfoxNamedBlock>;
  readonly entryElements: AshfoxNamedBlock[];
  readonly entryEmitters: AshfoxNamedBlock[];
  readonly uses: (AshfoxBareStmt | AshfoxNamedBlock)[];
  readonly assignments: AshfoxAssignStmt[];
}

const setUniqueEntry = <T>(
  map: Map<string, T>,
  key: string,
  value: T,
  file: string,
  span: SourceSpan,
  expected: string,
): void => {
  if (map.has(key)) {
    failVfx(file, span, expected, key);
  }
  map.set(key, value);
};

const collectVfxPalette = (stmt: AshfoxNamedBlock, file: string, acc: CollectedVfx): void => {
  const name = stmt.name ?? 'custom';
  if (acc.palettes.has(name) || acc.paletteBlocks.has(name)) {
    failVfx(file, stmt.span, 'unique palette name', name);
  }
  if (stmt.typedDesign?.schema === 'vfx_palette') {
    acc.palettes.set(name, { name, ...stmt.typedDesign.value });
    return;
  }
  const props = collectBlockAssigns(stmt.block, file, failVfx, true);
  if (hasPathPaletteColor(props)) {
    acc.paletteBlocks.set(name, stmt);
  } else {
    const pal = readPaletteBlockWithEnv(stmt, file);
    acc.palettes.set(pal.name, pal);
  }
};

const collectVfxParams = (stmt: AshfoxNamedBlock, file: string, acc: CollectedVfx): void => {
  for (const [k, v] of collectBlockAssigns(stmt.block, file, failVfx, false)) {
    setUniqueEntry(acc.params, k, v, file, v.span, 'unique key');
  }
};

const collectVfxTexture = (stmt: AshfoxNamedBlock, file: string, acc: CollectedVfx): void => {
  const name = stmt.name ?? failVfx(file, stmt.span, 'texture name', 'anonymous');
  if (!stmt.typeRef) failVfx(file, stmt.span, 'resource name : texture', name);
  readVfxTextureBody(stmt, file);
  setUniqueEntry(acc.textureBlocks, name, stmt, file, stmt.span, 'unique texture name');
};

const collectExportedVfxDecl = (decl: AshfoxNamedBlock, file: string, acc: CollectedVfx): void => {
  if (decl.blockKind === 'design') {
    if (decl.typedDesign?.schema === 'vfx_palette') collectVfxPalette(decl, file, acc);
    return;
  }
  if (decl.blockKind === 'resource') {
    return (decl.typeRef === 'palette' ? collectVfxPalette : collectVfxTexture)(decl, file, acc);
  }
  const id = decl.name ?? failVfx(file, decl.span, `exported ${decl.blockKind} name`, 'anonymous');
  const exportMaps = {
    element: acc.elementBlocks,
    emitter: acc.emitterBlocks,
    recipe: acc.recipeBlocks,
  } as const;
  if (Object.hasOwn(exportMaps, decl.blockKind)) {
    const kind = decl.blockKind as keyof typeof exportMaps;
    if (kind === 'recipe') validateRecipe(decl, file);
    setUniqueEntry(exportMaps[kind], id, decl, file, decl.span, `unique exported ${kind} name`);
  } else {
    failVfx(file, decl.span, 'exported palette, element, emitter, or recipe', decl.blockKind);
  }
};

const collectNamedVfxStmt = (stmt: AshfoxNamedBlock, file: string, acc: CollectedVfx): void => {
  if (stmt.blockKind === 'use' && stmt.name && !stmt.typeRef) acc.uses.push(stmt);
  else if (stmt.blockKind === 'preview') acc.previews.push(lowerPreviewFromBlock(stmt, file));
  else if (stmt.blockKind === 'params') collectVfxParams(stmt, file, acc);
  else if (stmt.blockKind === 'palette') collectVfxPalette(stmt, file, acc);
  else if (stmt.blockKind === 'resource') collectVfxTexture(stmt, file, acc);
  else if (stmt.blockKind === 'element') acc.entryElements.push(stmt);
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

const collectVfxStatements = (
  statements: readonly AshfoxStatement[],
  file: string,
): CollectedVfx => {
  const acc: CollectedVfx = {
    imports: [],
    outputs: [],
    previews: [],
    params: new Map(),
    designs: {},
    designChecks: {},
    palettes: new Map(),
    paletteBlocks: new Map(),
    elementBlocks: new Map(),
    emitterBlocks: new Map(),
    recipeBlocks: new Map(),
    textureBlocks: new Map(),
    entryElements: [],
    entryEmitters: [],
    uses: [],
    assignments: [],
  };
  SourceFailureError.readStatements(statements, (stmt) => {
    const outputs = lowerOutputsStmt(stmt, file);
    if (outputs !== null) acc.outputs.push(...outputs);
    else if (stmt.kind === 'import')
      acc.imports.push({
        path: stmt.path,
        alias: stmt.alias,
        pathSpan: stmt.pathSpan,
      });
    else if (stmt.kind === 'export') collectExportedVfxDecl(stmt.declaration, file, acc);
    else if (stmt.kind === 'named-block') collectNamedVfxStmt(stmt, file, acc);
    else if (stmt.kind === 'bare' && stmt.stmtKind === 'use') acc.uses.push(stmt);
    else if (stmt.kind === 'assign') acc.assignments.push(stmt);
    else failVfx(file, stmt.span, 'vfx statement', stmt.kind);
  });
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
  palettes: ReadonlyMap<string, VfxPalette>,
  file: string,
): VfxPalette => {
  if (paletteRef !== null) {
    const resolved = palettes.get(paletteRef);
    if (!resolved) {
      throw new VfxInputError({
        code: 'vfx.palette',
        file,
        ...(props.get('palette') ? { span: props.get('palette')!.span } : {}),
        pointer: 'palette',
        expected: 'declared palette name',
        actual: paletteRef,
      });
    }
    return resolved;
  }
  const inline = palettes.values().next().value;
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
  ...(readVfxProps(props, VFX_FIELD_SPECS.root, file, env) as Pick<
    VfxRecipe,
    'durationSeconds' | 'fps' | 'loop'
  >),
  palette,
  elements,
  emitters,
});

const needsDirectoryGraph = (acc: CollectedVfx, paletteRef: string | null): boolean =>
  acc.imports.length > 0 ||
  acc.uses.length > 0 ||
  acc.paletteBlocks.size > 0 ||
  (paletteRef !== null && Object.hasOwn(acc.designs, paletteRef)) ||
  acc.entryElements.some((el) => el.typeRef?.includes('.') ?? false) ||
  acc.entryEmitters.some((em) => em.typeRef?.includes('.') ?? false);

export const lowerVfxSource = (
  file: string,
  top: AshfoxTopDecl & { readonly kind: 'vfx' | 'module' },
): VfxSourceUnit => {
  const acc = collectVfxStatements(top.block.statements, file);
  const env: VfxParamEnv = acc.params;
  let props = new Map<string, AshfoxExpr>();
  let paletteRef: string | null = null;
  const elements: VfxElementSpec[] = [];
  const emitters: VfxEmitterSpec[] = [];
  const readRoot = () => {
    props = readVfxAssignments(acc.assignments, file);
    const palette = props.get('palette');
    if (palette) paletteRef = asName(palette, file, env);
  };
  // A standalone parse sees only this unit; other texture names wait for the workspace.
  const local: VfxTextureLookup = (ref) => {
    const block = acc.textureBlocks.get(ref);
    return block ? { block, file, params: Object.fromEntries(acc.params) } : 'deferred';
  };
  let standalone = false;
  const readEntries = () => {
    standalone = top.kind === 'vfx' && !needsDirectoryGraph(acc, paletteRef);
    if (!standalone) return;
    SourceFailureError.readStatements([...acc.entryElements, ...acc.entryEmitters], (stmt) => {
      if (stmt.blockKind !== 'element') {
        const emitter = readVfxEmitter(stmt, file, local, env);
        if (emitter) emitters.push(emitter);
      } else {
        const element = readVfxElement(stmt, file, local, env);
        if (element) elements.push(element);
      }
    });
  };
  SourceFailureError.readStatements([readRoot, readEntries], (read) => read());
  let recipe: VfxRecipe | null = null;
  if (
    standalone &&
    emitters.length === acc.entryEmitters.length &&
    elements.length === acc.entryElements.length
  ) {
    const palette = resolveVfxPalette(paletteRef, props, acc.palettes, file);
    recipe = buildVfxRecipe(top.name, props, palette, elements, emitters, file, env);
  }
  return deepFreeze({
    kind: top.kind,
    id: top.name,
    imports: acc.imports,
    outputs: acc.outputs,
    previews: acc.previews,
    params: Object.fromEntries(acc.params.entries()),
    ...(Object.keys(acc.designs).length > 0 ? { designs: acc.designs } : {}),
    ...(Object.keys(acc.designChecks).length > 0 ? { designChecks: acc.designChecks } : {}),
    palettes: Object.fromEntries(acc.palettes.entries()),
    ...(acc.paletteBlocks.size > 0
      ? { paletteBlocks: Object.fromEntries(acc.paletteBlocks.entries()) }
      : {}),
    elementBlocks: Object.fromEntries(acc.elementBlocks.entries()),
    emitterBlocks: Object.fromEntries(acc.emitterBlocks.entries()),
    recipeBlocks: Object.fromEntries(acc.recipeBlocks.entries()),
    textureBlocks: Object.fromEntries(acc.textureBlocks.entries()),
    entryElements: acc.entryElements,
    entryEmitters: acc.entryEmitters,
    uses: acc.uses,
    props: Object.fromEntries(props.entries()),
    paletteRef,
    recipe,
  });
};

export const parseVfxSource = (source: string, file: string): VfxSourceUnit => {
  const read = (text: string) =>
    lowerVfxSource(
      file,
      parseAshfoxTop(text, file, ['vfx', 'module'], failVfx, 'vfx or module top block'),
    );
  try {
    return read(source);
  } catch (error) {
    if (error instanceof SourceFailureError)
      error.verifyFixes(source, (repaired) => {
        const unit = read(repaired);
        return unit.kind === 'vfx' && !unit.imports.length && !unit.uses.length;
      });
    throw error;
  }
};

const validateRecipe = (decl: AshfoxNamedBlock, file: string) => {
  // Check each recipe before inheritance can mask duplicates. Named elements may repeat.
  const assignments: AshfoxAssignStmt[] = [];
  for (const stmt of decl.block.statements) {
    if (stmt.kind === 'assign') assignments.push(stmt);
    else if (stmt.kind !== 'named-block')
      failVfx(file, stmt.span, 'property assignment', stmt.kind);
  }
  readVfxAssignments(assignments, file);
};
