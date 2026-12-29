import { readLiteral } from '@ashfox/internal-contracts';
import { STRUCTURE_COORDINATE_LIMIT } from './bounds';
import { roomSchemas } from './roomSchema';
import { readCollision } from '../program/syntax/collision';
import { bindFields, enumField, openExpressions } from '../program/syntax/domainFields';
import { SourceFailureError } from '../source/failure';
import { readAssetTraits } from '../program/syntax/designReader';
import { DEFAULT_TRAITS, type AssetTraits } from '../program/syntax/schemas';
import { deepFreeze } from '../../immutable';
import {
  lowerOutputsStmt,
  javaDataVersion,
  type RawDeclaredOutput,
} from '../directory/declarations';
import { bindLookBlock, parseLookBlock, type ParsedLookBlock } from '../directory/lookDecl';
import { lowerPreviewFromBlock, type RawDeclaredPreview } from '../directory/previewDecl';
import { parseHooksSource } from '../../hooks/parse';
import { collectUsedHookAliases } from '../../hooks/resolve';
import type {
  AshfoxAssignStmt,
  AshfoxTopDecl,
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../program/syntax/blockAst';
import { addUniqueImport, parseAshfoxTop } from '../program/syntax/blockLowering';
import { extractExportedDesignData, type DesignCheck } from '../program/syntax/designExtract';

import {
  DEFAULT_DATA_VERSION,
  DEFAULT_STRUCTURE_DENSITY,
  STRUCTURE_BOUNDS_EXPECTED,
  computeValidatedStructureVolume,
  type IntVec3,
  type StructureDensity,
  type StructureImport,
  type StructureSourceOp,
  type StructureDesignRef,
  type StructurePaletteEntry,
  type StructureParamValue,
  type StructurePrefab,
  type StructureScalarExpr,
  type StructureSourceUnit,
} from './contract';
import { evaluateScalarExpr } from './expr';
import { designReference, exprToNumber, failAst } from './grammar';
import { STRUCTURE_OP_KINDS, parseOpStatements, parseSingleOp } from './ops';
import { readPaletteExpr } from './palette';

interface StructureDraft {
  readonly file: string;
  readonly kind: 'structure' | 'module';
  readonly imports: StructureImport[];
  readonly aliases: Set<string>;
  readonly outputs: RawDeclaredOutput[];
  readonly previews: RawDeclaredPreview[];
  traits: AssetTraits | null;
  support?: StructureSourceUnit['support'];
  look: ParsedLookBlock | null;
  readonly params: Record<string, StructureParamValue | StructureDesignRef>;
  readonly paramSources: Record<string, StructureScalarExpr>;
  readonly records: Record<string, import('../program/syntax/schemas').TypedDesign>;
  readonly rawDesigns: Record<string, Record<string, AshfoxExpr>>;
  readonly designChecks: Record<string, readonly DesignCheck[]>;
  readonly collisions: Map<string, AshfoxNamedBlock>;
  readonly palette: Record<string, StructurePaletteEntry | StructureDesignRef>;
  readonly prefabs: StructurePrefab<StructureDesignRef>[];
  readonly prefabNames: Set<string>;
  readonly ops: StructureSourceOp[];
  density: StructureDensity | null;
  seed: number | null;
  enclosure?: StructureSourceUnit['enclosure'];
  style?: string;
  size: IntVec3 | null;
  originY: number | null;
}

const readPalette = (block: AshfoxBlock, draft: StructureDraft): void => {
  for (const stmt of bindFields(openExpressions, block, draft.file, failAst)) {
    if (stmt.path in draft.palette) {
      return failAst(draft.file, stmt.span, `unique palette key ${stmt.path}`, stmt.path);
    }
    draft.palette[stmt.path] =
      designReference(stmt.value) ?? readPaletteExpr(stmt.value, draft.file);
  }
};

const readParams = (block: AshfoxBlock, draft: StructureDraft): void => {
  for (const stmt of bindFields(openExpressions, block, draft.file, failAst)) {
    if (stmt.path in draft.params) {
      return failAst(draft.file, stmt.span, `unique param ${stmt.path}`, stmt.path);
    }
    const ref = designReference(stmt.value);
    if (ref) {
      draft.params[stmt.path] = ref;
    } else if (stmt.value.kind === 'string' || stmt.value.kind === 'boolean') {
      draft.params[stmt.path] = stmt.value.value;
    } else {
      const scalar = stmt.value;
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

const SCALAR_HANDLERS: Readonly<
  Record<string, (stmt: AshfoxAssignStmt, draft: StructureDraft) => void>
> = {
  enclosure: (stmt, draft) => {
    const value = stmt.value;
    if (
      draft.kind !== 'structure' ||
      draft.enclosure ||
      value.kind !== 'path' ||
      (value.value !== 'enclosed' && value.value !== 'open')
    )
      return failAst(
        draft.file,
        stmt.span,
        'one enclosure = enclosed | open on a structure',
        value.kind === 'path' ? value.value : value.kind,
      );
    draft.enclosure = value.value;
  },
  style: (stmt, draft) => {
    const expr = stmt.value;
    if (draft.style || expr.kind !== 'path' || expr.segments.length !== 2)
      return failAst(draft.file, stmt.span, 'single style = alias.Design', stmt.path);
    draft.style = expr.value;
  },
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
  origin_y: (stmt, draft) => {
    if (draft.kind !== 'structure') failAst(draft.file, stmt.span, 'origin_y on a structure', '');
    if (draft.originY !== null) failAst(draft.file, stmt.span, 'single origin_y', stmt.path);
    const val = exprToNumber(stmt.value, draft.file);
    if (!Number.isSafeInteger(val) || val > 0 || val < -STRUCTURE_COORDINATE_LIMIT) {
      failAst(
        draft.file,
        stmt.span,
        `integer origin_y in -${STRUCTURE_COORDINATE_LIMIT}b..0b`,
        String(val),
      );
    }
    draft.originY = val;
  },
};

const readScalarAssign = (stmt: AshfoxAssignStmt, draft: StructureDraft): void => {
  const handler = SCALAR_HANDLERS[stmt.path];
  if (!handler)
    failAst(
      draft.file,
      stmt.span,
      'size, enclosure, style, density, seed, origin_y, or outputs',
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
  if (!exported && stmt.blockKind === 'collision') {
    if (!stmt.name || draft.collisions.has(stmt.name))
      return failAst(draft.file, stmt.span, 'unique collision palette key', stmt.name ?? 'missing');
    draft.collisions.set(stmt.name, stmt);
    return;
  }
  if (exported || draft.kind === 'module') {
    failAst(draft.file, stmt.span, 'export prefab declaration', stmt.blockKind);
  }
  readEntryBlock(stmt, draft);
};

const readEntryBlock = (stmt: AshfoxNamedBlock, draft: StructureDraft): void => {
  if (stmt.blockKind === 'support') {
    const { file } = draft;
    if (draft.support || stmt.name || stmt.typeRef)
      return failAst(file, stmt.span, 'one unnamed support block', stmt.name ?? stmt.blockKind);
    const { contact, reach } = roomSchemas.support_rule.fields;
    draft.support = Object.fromEntries(
      bindFields(openExpressions, stmt.block, file, failAst).map(({ path, span, value }) => {
        const key = enumField(path, contact.type.values, file, span, 'contact', failAst);
        const result = readLiteral(reach.type, value);
        if (!result.value)
          return failAst(file, value.span, 'support reach', key, undefined, result.diagnostics);
        return [key, result.value.value];
      }),
    );
    return;
  }
  if (stmt.blockKind === 'traits') {
    if (draft.traits) failAst(draft.file, stmt.span, 'single traits block', 'duplicate');
    draft.traits = readAssetTraits(stmt, draft.file, (message, span) =>
      failAst(draft.file, span, 'asset_traits', message),
    );
    return;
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
    'collision',
    'outputs',
    'preview',
    'look',
    'traits',
    'support',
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
  failAst(draft.file, stmt.span, 'structure statement', stmt.stmtKind);
};

const collectStructureDesigns = (
  statements: readonly AshfoxStatement[],
  draft: StructureDraft,
): void => {
  const {
    designs: extracted,
    checks,
    typedDesigns,
  } = extractExportedDesignData(statements, (design, check, span) =>
    failAst(draft.file, span, `passing design check "${design}.${check}"`, 'failed'),
  );
  Object.assign(draft.records, Object.fromEntries(typedDesigns));
  Object.assign(draft.designChecks, checks);
  for (const [designName, fields] of extracted) {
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
  traits: null,
  look: null,
  params: {},
  paramSources: {},
  records: Object.create(null),
  rawDesigns: {},
  designChecks: {},
  palette: {},
  collisions: new Map(),
  prefabs: [],
  prefabNames: new Set(),
  ops: [],
  density: null,
  seed: null,
  size: null,
  originY: null,
});

const nonEmptyRecord = <T>(record: Record<string, T>): Record<string, T> | undefined =>
  Object.keys(record).length > 0 ? record : undefined;

const buildStructureUnit = (
  draft: StructureDraft,
  id: string,
  hooks: ReturnType<typeof parseHooksSource>['unit'],
  look: StructureSourceUnit['look'],
): StructureSourceUnit => {
  const collisions = Object.fromEntries(
    [...draft.collisions].map(([key, stmt]) => {
      if (!Object.hasOwn(draft.palette, key))
        return failAst(draft.file, stmt.span, 'declared collision palette key', key);
      return [key, readCollision(stmt, draft.file, 'block', failAst)];
    }),
  );
  const hookAliases = [...collectUsedHookAliases(hooks)];
  const paramSources = nonEmptyRecord(draft.paramSources);
  const rawDesigns = nonEmptyRecord(draft.rawDesigns);
  const designChecks = nonEmptyRecord(draft.designChecks);
  return deepFreeze({
    kind: draft.kind,
    id,
    imports: draft.imports,
    ...(nonEmptyRecord(draft.records) ? { records: draft.records } : {}),
    ...(hookAliases.length > 0 ? { hookAliases } : {}),
    ...(hooks.schemas.length ? { hookSchemas: hooks.schemas } : {}),
    outputs: draft.outputs,
    previews: draft.previews,
    traits: draft.traits ?? DEFAULT_TRAITS,
    ...(draft.support && { support: draft.support }),
    ...(look ? { look } : {}),
    params: draft.params,
    ...(paramSources ? { paramSources } : {}),
    ...(rawDesigns ? { rawDesigns } : {}),
    ...(designChecks ? { designChecks } : {}),
    density: draft.density ?? DEFAULT_STRUCTURE_DENSITY,
    seed: draft.seed ?? 1,
    ...(draft.enclosure ? { enclosure: draft.enclosure } : {}),
    ...(draft.style ? { style: draft.style } : {}),
    size: draft.size,
    ...(draft.originY !== null && draft.originY < 0 ? { originY: draft.originY } : {}),
    dataVersion: javaDataVersion(draft.outputs, draft.file) ?? DEFAULT_DATA_VERSION,
    palette: draft.palette,
    ...(draft.collisions.size && { collisions }),
    prefabs: draft.prefabs,
    ops: draft.ops,
  });
};

export const parseStructureSource = (source: string, file: string): StructureSourceUnit => {
  const top = parseAshfoxTop(source, file, ['structure', 'module'], failAst);
  return lowerStructureSource(source, file, top);
};

export const lowerStructureSource = (
  source: string,
  file: string,
  top: AshfoxTopDecl & { readonly kind: 'structure' | 'module' },
): StructureSourceUnit => {
  const draft = createStructureDraft(file, top.kind);
  SourceFailureError.readStatements(top.block.statements, (stmt) => readTopMember(stmt, draft));
  collectStructureDesigns(top.block.statements, draft);
  if (draft.kind === 'structure' && (draft.size === null || draft.ops.length === 0)) {
    failAst(file, top.span, 'size and structure operations', 'missing');
  }
  const look =
    draft.kind === 'structure'
      ? bindLookBlock(draft.look, draft.imports, top.span, file, failAst)
      : undefined;
  const { unit } = parseHooksSource(source, file, { allowHostStatements: true });
  return buildStructureUnit(draft, top.name, unit, look);
};
