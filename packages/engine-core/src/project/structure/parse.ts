import { deepFreeze } from '../../immutable';
import { lowerOutputsStmt, type RawDeclaredOutput } from '../directory/declarations';
import { bindLookBlock, parseLookBlock, type ParsedLookBlock } from '../directory/lookDecl';
import { lowerPreviewFromBlock, type RawDeclaredPreview } from '../directory/previewDecl';
import { parseHooksSource } from '../../hooks/parse';
import { collectUsedHookAliases } from '../../hooks/resolve';
import type {
  AshfoxAssignStmt,
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../program/syntax/blockAst';
import {
  addUniqueImport,
  assertSimpleAssign,
  isHookPassBare,
  parseAshfoxTop,
} from '../program/syntax/blockLowering';
import { extractExportedDesignData, type DesignCheck } from '../program/syntax/designExtract';
import { lowerDesignValue } from '../program/syntax/designBuiltins';
import {
  DEFAULT_DATA_VERSION,
  DEFAULT_STRUCTURE_DENSITY,
  MAX_STRUCTURE_DIM,
  STRUCTURE_BOUNDS_EXPECTED,
  STRUCTURE_ROLES,
  StructureInputError,
  computeValidatedStructureVolume,
  type IntVec3,
  type StructureDensity,
  type StructureImport,
  type StructureOp,
  type StructurePaletteEntry,
  type StructureParamValue,
  type StructurePrefab,
  type StructureRole,
  type StructureScalarExpr,
  type StructureSourceUnit,
} from './contract';
import { evaluateScalarExpr } from './expr';
import { exprToNumber, exprToScalar, failAst } from './grammar';
import { STRUCTURE_OP_KINDS, parseOpStatements, parseSingleOp } from './ops';
import { formatBlockState, minecraftStateError, parseBlockState } from './state';

interface StructureDraft {
  readonly file: string;
  readonly kind: 'structure' | 'module';
  readonly imports: StructureImport[];
  readonly aliases: Set<string>;
  readonly outputs: RawDeclaredOutput[];
  readonly previews: RawDeclaredPreview[];
  look: ParsedLookBlock | null;
  readonly params: Record<string, StructureParamValue>;
  readonly paramSources: Record<string, StructureScalarExpr>;
  readonly designs: Record<string, Record<string, StructureParamValue>>;
  readonly rawDesigns: Record<string, Record<string, AshfoxExpr>>;
  readonly designChecks: Record<string, readonly DesignCheck[]>;
  readonly palette: Record<string, StructurePaletteEntry>;
  readonly prefabs: StructurePrefab[];
  readonly prefabNames: Set<string>;
  readonly ops: StructureOp[];
  density: StructureDensity | null;
  seed: number | null;
  size: IntVec3 | null;
  role: StructureRole | null;
  originY: number | null;
  dataVersion: number | null;
}

const readBlockState = (
  expr: Extract<AshfoxExpr, { kind: 'string' }>,
  file: string,
  expected = 'minecraft block state',
): string => {
  const error = minecraftStateError(expr.value);
  if (error !== null) return failAst(file, expr.span, expected, `${error} in "${expr.value}"`);
  return formatBlockState(parseBlockState(expr.value));
};

const readMixEntry = (
  expr: AshfoxExpr,
  file: string,
): { readonly state: string; readonly weight: number } => {
  if (expr.kind === 'string') {
    return { state: readBlockState(expr, file), weight: 1 };
  }
  if (expr.kind === 'binary' && expr.operator === '*' && expr.left.kind === 'string') {
    const state = readBlockState(expr.left, file);
    const weight = exprToNumber(expr.right, file, true);
    if (!Number.isFinite(weight) || weight <= 0) {
      return failAst(file, expr.right.span, 'positive mix weight', String(weight));
    }
    return { state, weight };
  }
  return failAst(file, expr.span, '"minecraft:..." [* weight]', expr.kind);
};

const readAssetPaletteEntry = (
  args: readonly AshfoxExpr[],
  file: string,
): StructurePaletteEntry => {
  const aliasExpr = args[0]!;
  if (aliasExpr.kind !== 'path' || aliasExpr.segments.length !== 1) {
    return failAst(file, aliasExpr.span, 'import alias', aliasExpr.kind);
  }
  const fallbackExpr = args[1]!;
  if (fallbackExpr.kind !== 'string') {
    return failAst(file, fallbackExpr.span, 'valid minecraft fallback state', fallbackExpr.kind);
  }
  return {
    kind: 'asset',
    alias: aliasExpr.value,
    fallback: readBlockState(fallbackExpr, file, 'valid minecraft fallback state'),
  };
};

const readPaletteExpr = (expr: AshfoxExpr, file: string): StructurePaletteEntry => {
  if (expr.kind === 'string') {
    return { kind: 'block', state: readBlockState(expr, file) };
  }
  if (expr.kind === 'call' && expr.callee === 'mix' && expr.args.length > 0) {
    return { kind: 'mix', entries: expr.args.map((arg) => readMixEntry(arg, file)) };
  }
  if (expr.kind === 'call' && expr.callee === 'asset') {
    if (expr.args.length !== 2) {
      return failAst(
        file,
        expr.span,
        'asset(alias, "minecraft:<blockstate>") with explicit fallback blockstate',
        `asset(...) with ${expr.args.length} argument(s)`,
      );
    }
    return readAssetPaletteEntry(expr.args, file);
  }
  return failAst(file, expr.span, 'minecraft state, mix(...), or asset(...)', expr.kind);
};

/** `alias.Design.field` over an imported alias; palettes resolve it to a block state later. */
const isDesignRef = (
  expr: AshfoxExpr,
  draft: StructureDraft,
): expr is Extract<AshfoxExpr, { kind: 'path' }> =>
  expr.kind === 'path' &&
  expr.value.split('.').length === 3 &&
  draft.aliases.has(expr.value.split('.')[0]!);

const readPalette = (block: AshfoxBlock, draft: StructureDraft): void => {
  for (const stmt of block.statements) {
    if (stmt.kind !== 'assign')
      return failAst(draft.file, stmt.span, 'palette key = value;', stmt.kind);
    assertSimpleAssign(stmt, draft.file, failAst, 'palette key = value;');
    if (stmt.path in draft.palette) {
      return failAst(draft.file, stmt.span, `unique palette key ${stmt.path}`, stmt.path);
    }
    draft.palette[stmt.path] = isDesignRef(stmt.value, draft)
      ? { kind: 'block', state: stmt.value.value }
      : readPaletteExpr(stmt.value, draft.file);
  }
};

const readParams = (block: AshfoxBlock, draft: StructureDraft): void => {
  for (const stmt of block.statements) {
    if (stmt.kind !== 'assign')
      return failAst(draft.file, stmt.span, 'param key = value;', stmt.kind);
    assertSimpleAssign(stmt, draft.file, failAst, 'param key = value;');
    if (stmt.path in draft.params) {
      return failAst(draft.file, stmt.span, `unique param ${stmt.path}`, stmt.path);
    }
    if (
      stmt.value.kind === 'string' ||
      stmt.value.kind === 'boolean' ||
      isDesignRef(stmt.value, draft)
    ) {
      draft.params[stmt.path] = stmt.value.value;
    } else {
      const scalar = exprToScalar(stmt.value, draft.file);
      draft.paramSources[stmt.path] = scalar;
      draft.params[stmt.path] = evaluateScalarExpr(scalar, draft.params, draft.file, 'params');
    }
  }
};

const readSizeVec3 = (expr: AshfoxExpr, file: string): IntVec3 => {
  if (expr.kind !== 'tuple' || expr.elements.length !== 3) {
    return failAst(file, expr.span, 'size = (w, h, d)', expr.kind);
  }
  const [w, h, d] = expr.elements.map((el: AshfoxExpr) => exprToNumber(el, file)) as [
    number,
    number,
    number,
  ];
  const size: IntVec3 = [w, h, d];
  if (computeValidatedStructureVolume(size) === null) {
    failAst(file, expr.span, STRUCTURE_BOUNDS_EXPECTED, `(${w}, ${h}, ${d})`);
  }
  return size;
};

const readStructureRole = (expr: AshfoxExpr, file: string): StructureRole => {
  const name = expr.kind === 'path' && expr.segments.length === 1 ? expr.segments[0] : undefined;
  return (
    STRUCTURE_ROLES.find((role) => role === name) ??
    failAst(file, expr.span, 'building role', name ?? expr.kind, [...STRUCTURE_ROLES])
  );
};

const SCALAR_HANDLERS: Readonly<
  Record<string, (stmt: AshfoxAssignStmt, draft: StructureDraft) => void>
> = {
  size: (stmt, draft) => {
    if (draft.size !== null) failAst(draft.file, stmt.span, 'single size', stmt.path);
    draft.size = readSizeVec3(stmt.value, draft.file);
  },
  density: (stmt, draft) => {
    if (draft.density !== null) failAst(draft.file, stmt.span, 'single density', stmt.path);
    const val = exprToNumber(stmt.value, draft.file);
    if (val !== 1 && val !== 2) failAst(draft.file, stmt.span, 'density = 1 or 2', String(val));
    draft.density = val as StructureDensity;
  },
  seed: (stmt, draft) => {
    if (draft.seed !== null) failAst(draft.file, stmt.span, 'single seed', stmt.path);
    const val = exprToNumber(stmt.value, draft.file);
    if (!Number.isSafeInteger(val)) failAst(draft.file, stmt.span, 'integer seed', String(val));
    draft.seed = val;
  },
  role: (stmt, draft) => {
    if (draft.kind !== 'structure') failAst(draft.file, stmt.span, 'role on a structure', 'module');
    if (draft.role !== null) failAst(draft.file, stmt.span, 'single role', stmt.path);
    draft.role = readStructureRole(stmt.value, draft.file);
  },
  origin_y: (stmt, draft) => {
    if (draft.kind !== 'structure') failAst(draft.file, stmt.span, 'origin_y on a structure', '');
    if (draft.originY !== null) failAst(draft.file, stmt.span, 'single origin_y', stmt.path);
    const val = exprToNumber(stmt.value, draft.file);
    if (!Number.isSafeInteger(val) || val > 0 || val < -MAX_STRUCTURE_DIM) {
      failAst(draft.file, stmt.span, `integer origin_y in -${MAX_STRUCTURE_DIM}b..0b`, String(val));
    }
    draft.originY = val;
  },
  data_version: (stmt, draft) => {
    if (draft.dataVersion !== null)
      failAst(draft.file, stmt.span, 'single data_version', stmt.path);
    const val = exprToNumber(stmt.value, draft.file);
    if (!Number.isSafeInteger(val)) failAst(draft.file, stmt.span, 'integer data_version', '');
    draft.dataVersion = val;
  },
};

const readScalarAssign = (stmt: AshfoxAssignStmt, draft: StructureDraft): void => {
  const handler = SCALAR_HANDLERS[stmt.path];
  if (!handler)
    failAst(
      draft.file,
      stmt.span,
      'size, density, seed, role, origin_y, data_version, or outputs',
      stmt.path,
      [...Object.keys(SCALAR_HANDLERS), 'outputs'],
    );
  handler(stmt, draft);
};

const addPrefabDecl = (stmt: AshfoxNamedBlock, exported: boolean, draft: StructureDraft): void => {
  if (!stmt.name) return failAst(draft.file, stmt.span, 'prefab <name> { ... }', 'unnamed');
  if (draft.kind === 'module' && !exported) {
    return failAst(draft.file, stmt.span, 'export prefab inside module', stmt.name);
  }
  if (draft.prefabNames.has(stmt.name)) {
    return failAst(draft.file, stmt.span, `unique prefab ${stmt.name}`, stmt.name);
  }
  draft.prefabNames.add(stmt.name);
  draft.prefabs.push({
    id: stmt.name,
    exported,
    ops: parseOpStatements(stmt.block.statements, draft.file),
  });
};

const readNamedDecl = (stmt: AshfoxNamedBlock, exported: boolean, draft: StructureDraft): void => {
  if (stmt.blockKind === 'schema') return;
  if (exported && stmt.blockKind === 'design') return;
  if (stmt.blockKind === 'prefab') return addPrefabDecl(stmt, exported, draft);
  if (!exported && stmt.blockKind === 'params' && stmt.name === null) {
    return readParams(stmt.block, draft);
  }
  if (!exported && stmt.blockKind === 'palette' && stmt.name === null) {
    return readPalette(stmt.block, draft);
  }
  if (exported || draft.kind === 'module') {
    failAst(draft.file, stmt.span, 'export prefab declaration', stmt.blockKind);
  }
  if (stmt.blockKind === 'preview') {
    draft.previews.push(lowerPreviewFromBlock(stmt, draft.file));
    return;
  }
  if (stmt.blockKind === 'look') {
    if (draft.look) failAst(draft.file, stmt.span, 'single look block', 'duplicate');
    draft.look = parseLookBlock(stmt, draft.file, failAst);
    return;
  }
  if (STRUCTURE_OP_KINDS.has(stmt.blockKind)) {
    draft.ops.push(parseSingleOp(stmt, draft.file, 0));
    return;
  }
  failAst(draft.file, stmt.span, 'structure declaration or operation', stmt.blockKind, [
    'prefab',
    'params',
    'palette',
    'outputs',
    'preview',
    'look',
    ...STRUCTURE_OP_KINDS,
  ]);
};

const readTopMember = (stmt: AshfoxStatement, draft: StructureDraft): void => {
  if (draft.kind !== 'module') {
    const outputs = lowerOutputsStmt(stmt, draft.file);
    if (outputs !== null) {
      draft.outputs.push(...outputs);
      return;
    }
  }
  if (stmt.kind === 'import') {
    addUniqueImport(draft.imports, draft.aliases, stmt, draft.file, failAst);
    return;
  }
  if (stmt.kind === 'export') {
    readNamedDecl(stmt.declaration, true, draft);
    return;
  }
  if (stmt.kind === 'assign') {
    if (draft.kind === 'module') failAst(draft.file, stmt.span, 'export prefab', stmt.path);
    readScalarAssign(stmt, draft);
    return;
  }
  if (stmt.kind === 'named-block') {
    readNamedDecl(stmt, false, draft);
    return;
  }
  if (isHookPassBare(stmt)) return;
  failAst(draft.file, stmt.span, 'structure statement', stmt.stmtKind);
};

const collectStructureDesigns = (
  statements: readonly AshfoxStatement[],
  draft: StructureDraft,
): void => {
  const { designs: extracted, checks } = extractExportedDesignData(
    statements,
    (design, check, span) =>
      failAst(draft.file, span, `passing design check "${design}.${check}"`, 'failed'),
  );
  Object.assign(draft.designChecks, checks);
  for (const [designName, fields] of extracted) {
    const rec: Record<string, StructureParamValue> = {};
    for (const [k, expr] of fields) {
      const val = lowerDesignValue(expr);
      if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'string') {
        rec[k] = val;
      }
    }
    draft.designs[designName] = rec;
    draft.rawDesigns[designName] = Object.fromEntries(fields.entries());
  }
};

const createStructureDraft = (file: string, kind: 'structure' | 'module'): StructureDraft => ({
  file,
  kind,
  imports: [],
  aliases: new Set(),
  outputs: [],
  previews: [],
  look: null,
  params: {},
  paramSources: {},
  designs: {},
  rawDesigns: {},
  designChecks: {},
  palette: {},
  prefabs: [],
  prefabNames: new Set(),
  ops: [],
  density: null,
  seed: null,
  size: null,
  role: null,
  originY: null,
  dataVersion: null,
});

const nonEmptyRecord = <T>(record: Record<string, T>): Record<string, T> | undefined =>
  Object.keys(record).length > 0 ? record : undefined;

const buildStructureUnit = (
  draft: StructureDraft,
  id: string,
  hookAliases: readonly string[],
  look: StructureSourceUnit['look'],
): StructureSourceUnit => {
  const paramSources = nonEmptyRecord(draft.paramSources);
  const designs = nonEmptyRecord(draft.designs);
  const rawDesigns = nonEmptyRecord(draft.rawDesigns);
  const designChecks = nonEmptyRecord(draft.designChecks);
  return deepFreeze({
    kind: draft.kind,
    id,
    imports: draft.imports,
    ...(hookAliases.length > 0 ? { hookAliases } : {}),
    outputs: draft.outputs,
    previews: draft.previews,
    ...(look ? { look } : {}),
    params: draft.params,
    ...(paramSources ? { paramSources } : {}),
    ...(designs ? { designs } : {}),
    ...(rawDesigns ? { rawDesigns } : {}),
    ...(designChecks ? { designChecks } : {}),
    density: draft.density ?? DEFAULT_STRUCTURE_DENSITY,
    seed: draft.seed ?? 1,
    size: draft.size,
    ...(draft.role !== null ? { role: draft.role } : {}),
    ...(draft.originY !== null && draft.originY < 0 ? { originY: draft.originY } : {}),
    dataVersion: draft.dataVersion ?? DEFAULT_DATA_VERSION,
    palette: draft.palette,
    prefabs: draft.prefabs,
    ops: draft.ops,
  });
};

export const parseStructureSource = (source: string, file: string): StructureSourceUnit => {
  const top = parseAshfoxTop(
    source,
    file,
    ['structure', 'module'],
    (span, message) => {
      throw new StructureInputError({
        code: 'structure.syntax',
        file,
        span,
        expected: 'valid ashfox 1 structure or module source',
        actual: message,
      });
    },
    failAst,
  );
  const draft = createStructureDraft(file, top.kind);
  for (const stmt of top.block.statements) readTopMember(stmt, draft);
  collectStructureDesigns(top.block.statements, draft);
  if (draft.kind === 'structure' && (draft.size === null || draft.ops.length === 0)) {
    failAst(file, top.span, 'size and structure operations', 'missing');
  }
  const look =
    draft.kind === 'structure'
      ? bindLookBlock(draft.look, draft.imports, top.span, file, failAst)
      : undefined;
  const hookAliases = [
    ...collectUsedHookAliases(parseHooksSource(source, file, { allowHostStatements: true }).unit),
  ];
  return buildStructureUnit(draft, top.name, hookAliases, look);
};
