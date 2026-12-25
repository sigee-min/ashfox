import { HOOK_PASS_KINDS } from '@ashfox/internal-contracts/program';
import { SourceFailureError } from '../source/failure';
import { spriteSchemas } from './schema';
import type { SourceImport } from '../program/syntax/blockAst';
import { SHAPE_KINDS, SHAPE_KEYS_BY_KIND, normalizeShapeBlock } from '../../textures/shape/source';
import { deepFreeze } from '../../immutable';
import { lowerOutputsStmt, type RawDeclaredOutput } from '../directory/declarations';
import { lowerPreviewFromBlock, type RawDeclaredPreview } from '../directory/previewDecl';
import type {
  AshfoxAssignStmt,
  AshfoxTopDecl,
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
  AshfoxUnit,
} from '../program/syntax/blockAst';
import {
  addUniqueImport,
  assertSimpleAssign,
  createDomainFail,
  decodeUnitNumber,
  parseAshfoxTop,
} from '../program/syntax/blockLowering';
import { extractExportedDesignData, type DesignCheck } from '../program/syntax/designExtract';
import { lowerDesignValue } from '../program/syntax/designBuiltins';
import { parseHooksSource } from '../../hooks/parse';
import { collectUsedHookAliases } from '../../hooks/resolve';
import { copySourceSpans, noteSourceSpan } from '../source/spans';
import { ASHFOX_UNITS } from '../source/suggest';
import { SpriteInputError } from './contract';
import {
  PIXEL_KEYS,
  deriveCylinderAxis,
  lowerSpriteTileDecl,
  type SpriteTileDecl,
  type SpriteTileDraft,
} from './sourceTile';

export interface SpriteSourceUnit {
  readonly kind: 'sprite' | 'module';
  readonly id: string;
  readonly imports: readonly SourceImport[];
  readonly hookAliases?: readonly string[];
  readonly outputs: readonly RawDeclaredOutput[];
  readonly previews: readonly RawDeclaredPreview[];
  readonly masks: readonly Record<string, unknown>[];
  readonly materials: readonly Record<string, unknown>[];
  readonly finishes: readonly Record<string, unknown>[];
  readonly tiles?: Readonly<Record<string, SpriteTileDecl>>;
  readonly designs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly rawDesigns?: Readonly<Record<string, Readonly<Record<string, AshfoxExpr>>>>;
  readonly designChecks?: Readonly<Record<string, readonly DesignCheck[]>>;
  readonly item: Readonly<Record<string, unknown>> | null;
}

interface ParsedMembers {
  readonly file: string;
  readonly kind: 'sprite' | 'module';
  readonly imports: SourceImport[];
  readonly aliases: Set<string>;
  readonly outputs: RawDeclaredOutput[];
  readonly previews: RawDeclaredPreview[];
  readonly masks: Record<string, unknown>[];
  readonly materials: Record<string, unknown>[];
  readonly finishes: Record<string, unknown>[];
  readonly tiles: Record<string, SpriteTileDecl>;
  readonly designs: Record<string, Record<string, unknown>>;
  readonly rawDesigns: Record<string, Record<string, AshfoxExpr>>;
  readonly layers: Record<string, unknown>[];
  readonly item: Record<string, unknown>;
}

const LAYER_OPS = new Set(['fill', 'part', 'erase', 'outline', 'pattern']);
const DECL_KINDS = new Set(['mask', 'material', 'finish']);
const TILE_OWNED_FIELDS = new Set(['id', 'profile', 'layers']);

const SPRITE_PLAIN_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'ratio']);
const SPRITE_PIXEL_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'texel']);

const failSyntax = createDomainFail('sprite.syntax', 'sprite', (detail) => {
  throw new SpriteInputError(detail);
});

const exprNumber = (expr: AshfoxExpr, file: string, pixels: boolean, sign: number): number => {
  if (expr.kind !== 'number') {
    return failSyntax(file, expr.span, 'number', expr.kind);
  }
  if (expr.unit === 'texel' && !pixels) {
    return failSyntax(file, expr.span, 'unitless number', expr.text + expr.rawUnit);
  }
  if (expr.unit === 'ratio' && expr.rawUnit === '%' && pixels) {
    return failSyntax(file, expr.span, 'pixel literal', expr.text + '%');
  }
  const decoded = decodeUnitNumber(expr, pixels ? SPRITE_PIXEL_UNITS : SPRITE_PLAIN_UNITS);
  if (decoded.ok) return decoded.value * sign;
  return failSyntax(
    file,
    expr.span,
    pixels ? 'px or number' : 'unitless number',
    expr.rawUnit,
    pixels ? ['px'] : ASHFOX_UNITS,
  );
};

const signedExprNumber = (expr: AshfoxExpr, file: string, pixels: boolean): number =>
  expr.kind === 'unary' && expr.operand.kind === 'number'
    ? exprNumber(expr.operand, file, pixels, expr.operator === '-' ? -1 : 1)
    : exprNumber(expr, file, pixels, 1);

const parseTileCanvas = (expr: AshfoxExpr, file: string): readonly [number, number] => {
  if (expr.kind !== 'tuple' && expr.kind !== 'list') {
    return failSyntax(file, expr.span, 'two positive integer pixel dimensions', expr.kind);
  }
  if (expr.elements.length !== 2) {
    const count = expr.elements.length;
    return failSyntax(
      file,
      expr.span,
      'two positive integer pixel dimensions',
      `${count} element${count === 1 ? '' : 's'}`,
    );
  }
  const dim = (elem: AshfoxExpr): number => {
    const value = signedExprNumber(elem, file, true);
    if (!Number.isSafeInteger(value) || value <= 0) {
      return failSyntax(file, elem.span, 'positive integer pixel dimension', String(value));
    }
    return value;
  };
  return [dim(expr.elements[0]!), dim(expr.elements[1]!)];
};

const exprToValue = (expr: AshfoxExpr, file: string, pixels: boolean, depth = 0): unknown => {
  if (depth > 16) failSyntax(file, expr.span, 'nesting <= 16', 'deep expression');
  if (expr.kind === 'number' || (expr.kind === 'unary' && expr.operand.kind === 'number')) {
    return signedExprNumber(expr, file, pixels);
  }
  if (expr.kind === 'string' || expr.kind === 'color' || expr.kind === 'boolean') {
    return expr.value;
  }
  if (expr.kind === 'path') return expr.value;
  if (expr.kind === 'tuple' || expr.kind === 'list') {
    return expr.elements.map((elem) => exprToValue(elem, file, pixels, depth + 1));
  }
  if (expr.kind === 'map') {
    const out: Record<string, unknown> = {};
    for (const entry of expr.entries) {
      out[entry.key] = exprToValue(entry.value, file, PIXEL_KEYS.has(entry.key), depth + 1);
    }
    return out;
  }
  return failSyntax(file, expr.span, 'literal value', expr.kind);
};

const addSubblockField = (
  key: 'pattern' | 'grain',
  stmt: AshfoxNamedBlock,
  inner: Record<string, unknown>,
  record: Record<string, unknown>,
  file: string,
): void => {
  if (key === 'pattern' && !stmt.name) {
    failSyntax(file, stmt.span, 'pattern <kind> { ... }', 'unnamed pattern');
  }
  if (key in record) failSyntax(file, stmt.span, `unique ${key}`, `duplicate ${key}`);
  const tagged =
    key === 'pattern'
      ? { kind: stmt.name!, ...inner }
      : stmt.name
        ? { mode: stmt.name, ...inner }
        : inner;
  record[key] = key === 'pattern' ? copySourceSpans(inner, tagged) : tagged;
  noteSourceSpan(record, key, file, stmt.span);
};

const appendMaskShape = (
  stmt: AshfoxNamedBlock,
  inner: Record<string, unknown>,
  record: Record<string, unknown>,
  file: string,
): void => {
  const mode = inner.mode;
  const body = { ...inner };
  delete body.mode;
  const shape = normalizeShapeBlock(stmt.blockKind, body, (expected, actual) =>
    failSyntax(file, stmt.span, expected, actual),
  );
  const entry = mode !== undefined ? { shape, mode } : { shape };
  const list = Array.isArray(record.shapes) ? (record.shapes as unknown[]) : [];
  list.push(entry);
  record.shapes = list;
  noteSourceSpan(record, 'shapes', file, stmt.span);
};

const lowerNamedSubblock = (
  stmt: AshfoxNamedBlock,
  record: Record<string, unknown>,
  file: string,
  depth: number,
  forMask = false,
): void => {
  if (stmt.typeRef) {
    failSyntax(file, stmt.span, 'plain block header', stmt.blockKind);
  }
  const inner = lowerBlock(stmt.block, file, depth + 1, false);
  if (stmt.blockKind === 'pattern' || stmt.blockKind === 'grain') {
    addSubblockField(stmt.blockKind, stmt, inner, record, file);
    return;
  }
  if (SHAPE_KINDS.has(stmt.blockKind)) {
    if (forMask) {
      appendMaskShape(stmt, inner, record, file);
      return;
    }
    if (stmt.name === null) {
      if ('shape' in record) failSyntax(file, stmt.span, 'unique shape', 'duplicate shape');
      record.shape = normalizeShapeBlock(stmt.blockKind, inner, (expected, actual) =>
        failSyntax(file, stmt.span, expected, actual),
      );
      noteSourceSpan(record, 'shape', file, stmt.span);
      return;
    }
  }
  if (stmt.name !== null || Object.hasOwn(record, stmt.blockKind)) {
    failSyntax(file, stmt.span, 'unique unnamed property block', stmt.blockKind);
  }
  record[stmt.blockKind] = inner;
  noteSourceSpan(record, stmt.blockKind, file, stmt.span);
};

const lowerAssign = (
  stmt: AshfoxAssignStmt,
  record: Record<string, unknown>,
  file: string,
): void => {
  assertSimpleAssign(stmt, file, failSyntax);
  if (Object.hasOwn(record, stmt.path)) {
    failSyntax(file, stmt.span, 'unique property ' + stmt.path, stmt.path);
  }
  record[stmt.path] = exprToValue(stmt.value, file, PIXEL_KEYS.has(stmt.path));
  noteSourceSpan(record, stmt.path, file, stmt.span);
  if (stmt.path === 'rows' && (stmt.value.kind === 'list' || stmt.value.kind === 'tuple')) {
    stmt.value.elements.forEach((row, i) => noteSourceSpan(record, 'rows/' + i, file, row.span));
  }
};

const lowerBlock = (
  block: AshfoxBlock,
  file: string,
  depth = 0,
  forMask = false,
): Record<string, unknown> => {
  if (depth > 16) failSyntax(file, block.span, 'nesting <= 16', 'deep block');
  const record: Record<string, unknown> = {};
  noteSourceSpan(record, '', file, block.span);
  SourceFailureError.readStatements(block.statements, (stmt) => {
    if (stmt.kind === 'assign') lowerAssign(stmt, record, file);
    else if (stmt.kind === 'named-block') lowerNamedSubblock(stmt, record, file, depth, forMask);
    else failSyntax(file, stmt.span, 'assignment or block', stmt.kind);
  });
  return record;
};

const lowerTileStmt = (file: string, stmt: AshfoxStatement, draft: SpriteTileDraft): void => {
  if (stmt.kind === 'assign') {
    assertSimpleAssign(stmt, file, failSyntax);
    if (TILE_OWNED_FIELDS.has(stmt.path)) {
      failSyntax(file, stmt.span, `declaration-owned ${stmt.path}`, stmt.path);
    }
    if (stmt.path === 'canvas') {
      if (draft.canvas !== undefined) {
        failSyntax(file, stmt.span, 'unique property canvas', 'canvas');
      }
      draft.canvas = parseTileCanvas(stmt.value, file);
      return;
    }
    lowerAssign(stmt, draft.properties, file);
    return;
  }
  if (stmt.kind === 'named-block') {
    if (TILE_OWNED_FIELDS.has(stmt.blockKind) || stmt.blockKind === 'canvas') {
      failSyntax(
        file,
        stmt.span,
        stmt.blockKind === 'canvas'
          ? 'canvas = (width, height);'
          : `declaration-owned ${stmt.blockKind}`,
        stmt.blockKind,
      );
    }
    if (SHAPE_KINDS.has(stmt.blockKind)) {
      addShapeLayer(file, draft.layers, stmt);
      return;
    }
    if (LAYER_OPS.has(stmt.blockKind)) {
      addLayerBlock(file, draft.layers, stmt);
      return;
    }
    failSyntax(file, stmt.span, 'tile layer or property', stmt.blockKind, [
      ...SHAPE_KINDS,
      ...LAYER_OPS,
      'canvas',
      ...Object.keys(spriteSchemas.tile.fields),
    ]);
    return;
  }
  failSyntax(file, stmt.span, 'tile layer or property', stmt.kind);
};

const addExportedDecl = (members: ParsedMembers, decl: AshfoxNamedBlock): void => {
  if (decl.blockKind !== 'resource')
    failSyntax(members.file, decl.span, 'resource', decl.blockKind);
  const type = decl.typeRef ?? '';
  if (type === 'tile') {
    const name = decl.name;
    if (!name) {
      return failSyntax(members.file, decl.span, 'named tile declaration', decl.blockKind);
    }
    if (Object.hasOwn(members.tiles, name)) {
      return failSyntax(members.file, decl.span, 'unique tile declaration', name);
    }
    members.tiles[name] = lowerSpriteTileDecl(members.file, decl, (stmt, draft) =>
      lowerTileStmt(members.file, stmt, draft),
    );
    return;
  }
  if (!DECL_KINDS.has(type) || !decl.name) {
    failSyntax(members.file, decl.span, 'mask, material, finish, or tile', decl.blockKind);
  }
  const record = lowerBlock(decl.block, members.file, 0, type === 'mask');
  if (Object.hasOwn(record, 'id')) {
    failSyntax(members.file, decl.span, 'declaration-owned id', 'id');
  }
  const entry = copySourceSpans(record, { id: decl.name!, ...record });
  noteSourceSpan(entry, '', members.file, decl.span);
  if (type === 'mask') members.masks.push(entry);
  else if (type === 'finish') members.finishes.push(entry);
  else members.materials.push(entry);
};

const addShapeLayer = (
  file: string,
  layers: Record<string, unknown>[],
  stmt: AshfoxNamedBlock,
): void => {
  if (!stmt.name) failSyntax(file, stmt.span, 'named shape layer', stmt.blockKind);
  const body = lowerBlock(stmt.block, file);
  if ('id' in body || 'op' in body) {
    failSyntax(file, stmt.span, 'declaration-owned layer id and op', 'id/op');
  }
  const shapeKeys = new Set(SHAPE_KEYS_BY_KIND[stmt.blockKind] ?? []);
  const shapeInput: Record<string, unknown> = copySourceSpans(body, {});
  const layerBody: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (shapeKeys.has(k)) shapeInput[k] = v;
    else layerBody[k] = v;
  }
  const shape = normalizeShapeBlock(stmt.blockKind, shapeInput, (expected, actual) =>
    failSyntax(file, stmt.span, expected, actual),
  );
  deriveCylinderAxis(shape, layerBody);
  const layer = copySourceSpans(body, { id: stmt.name, op: 'shape', shape, ...layerBody });
  noteSourceSpan(layer, '', file, stmt.span);
  noteSourceSpan(layer, 'shape', file, stmt.span);
  layers.push(layer);
};

const addLayerBlock = (
  file: string,
  layers: Record<string, unknown>[],
  stmt: AshfoxNamedBlock,
): void => {
  if (!stmt.name) failSyntax(file, stmt.span, 'named layer', stmt.blockKind);
  const body = lowerBlock(stmt.block, file);
  if ('id' in body || 'op' in body) {
    failSyntax(file, stmt.span, 'declaration-owned layer id and op', 'id/op');
  }
  const layer = copySourceSpans(body, { id: stmt.name, op: stmt.blockKind, ...body });
  noteSourceSpan(layer, '', file, stmt.span);
  layers.push(layer);
};

const handleTopNamedBlock = (members: ParsedMembers, stmt: AshfoxNamedBlock): void => {
  if (HOOK_PASS_KINDS.has(stmt.blockKind)) return;
  if (stmt.blockKind === 'preview') {
    if (members.kind !== 'sprite') failSyntax(members.file, stmt.span, 'export decl', 'preview');
    members.previews.push(lowerPreviewFromBlock(stmt, members.file));
    return;
  }
  if (members.kind === 'module') {
    failSyntax(members.file, stmt.span, 'export resource declaration', stmt.blockKind);
  }
  if (stmt.blockKind === 'resource') {
    addExportedDecl(members, stmt);
    return;
  }
  if (SHAPE_KINDS.has(stmt.blockKind)) {
    addShapeLayer(members.file, members.layers, stmt);
    return;
  }
  if (LAYER_OPS.has(stmt.blockKind)) {
    addLayerBlock(members.file, members.layers, stmt);
    return;
  }
  if (stmt.name !== null || Object.hasOwn(members.item, stmt.blockKind)) {
    failSyntax(members.file, stmt.span, 'unique sprite property', stmt.blockKind, [
      ...SHAPE_KINDS,
      ...LAYER_OPS,
      ...DECL_KINDS,
      'outputs',
      'preview',
      ...Object.keys(spriteSchemas.item.fields),
    ]);
  }
  members.item[stmt.blockKind] = lowerBlock(stmt.block, members.file);
  noteSourceSpan(members.item, stmt.blockKind, members.file, stmt.span);
};

const handleTopStatement = (members: ParsedMembers, stmt: AshfoxStatement): void => {
  if (members.kind === 'sprite') {
    const outputs = lowerOutputsStmt(stmt, members.file);
    if (outputs !== null) {
      members.outputs.push(...outputs);
      return;
    }
  }
  if (stmt.kind === 'import') {
    addUniqueImport(members.imports, members.aliases, stmt, members.file, failSyntax);
    return;
  }
  if (stmt.kind === 'export') {
    if (stmt.declaration.blockKind === 'schema' || stmt.declaration.blockKind === 'design') return;
    addExportedDecl(members, stmt.declaration);
    return;
  }
  if (stmt.kind === 'assign') {
    if (members.kind === 'module') {
      failSyntax(members.file, stmt.span, 'export declaration', stmt.path);
    }
    if (!Object.hasOwn(spriteSchemas.item.fields, stmt.path))
      failSyntax(
        members.file,
        stmt.span,
        'sprite item field',
        stmt.path,
        Object.keys(spriteSchemas.item.fields),
      );
    lowerAssign(stmt, members.item, members.file);
    return;
  }
  if (stmt.kind === 'named-block') {
    handleTopNamedBlock(members, stmt);
    return;
  }
  failSyntax(members.file, stmt.span, 'sprite declaration or property', stmt.stmtKind);
};

const collectSpriteDesigns = (
  statements: readonly AshfoxStatement[],
  file: string,
  members: ParsedMembers,
): Record<string, readonly DesignCheck[]> => {
  const { designs: extracted, checks } = extractExportedDesignData(
    statements,
    (design, check, span) =>
      failSyntax(file, span, `passing design check "${design}.${check}"`, 'failed'),
  );
  for (const [designName, fields] of extracted) {
    const record: Record<string, unknown> = {};
    for (const [field, expr] of fields) {
      const val = lowerDesignValue(expr);
      if (val !== undefined) record[field] = val;
    }
    members.designs[designName] = record;
    members.rawDesigns[designName] = Object.fromEntries(fields.entries());
  }
  return checks;
};

/** Native `ashfox 1` syntax for sprites and reusable sprite modules. */
export const parseSpriteSource = (source: string, file: string): SpriteSourceUnit => {
  const top = parseAshfoxTop(source, file, ['sprite', 'module'], failSyntax);
  return lowerSpriteSource(source, file, top);
};

export const lowerSpriteSource = (
  source: string,
  file: string,
  top: AshfoxTopDecl & { readonly kind: 'sprite' | 'module' },
): SpriteSourceUnit => {
  const kind: 'sprite' | 'module' = top.kind === 'sprite' ? 'sprite' : 'module';
  const layers: Record<string, unknown>[] = [];
  const members: ParsedMembers = {
    file,
    kind,
    imports: [],
    aliases: new Set(),
    outputs: [],
    previews: [],
    masks: [],
    materials: [],
    finishes: [],
    tiles: Object.create(null),
    designs: {},
    rawDesigns: {},
    layers,
    item: { id: top.name, layers },
  };
  noteSourceSpan(members.item, '', file, top.span);
  SourceFailureError.readStatements(top.block.statements, (stmt) =>
    handleTopStatement(members, stmt),
  );
  const designChecks = collectSpriteDesigns(top.block.statements, file, members);
  const hookAliases = [
    ...collectUsedHookAliases(parseHooksSource(source, file, { allowHostStatements: true }).unit),
  ];
  return deepFreeze({
    kind,
    id: top.name,
    imports: members.imports,
    ...(hookAliases.length > 0 ? { hookAliases } : {}),
    outputs: members.outputs,
    previews: members.previews,
    masks: members.masks,
    materials: members.materials,
    finishes: members.finishes,
    ...(Object.keys(members.tiles).length > 0 ? { tiles: members.tiles } : {}),
    ...(Object.keys(members.designs).length > 0 ? { designs: members.designs } : {}),
    ...(Object.keys(members.rawDesigns).length > 0 ? { rawDesigns: members.rawDesigns } : {}),
    ...(Object.keys(designChecks).length > 0 ? { designChecks } : {}),
    item: kind === 'sprite' ? members.item : null,
  });
};
