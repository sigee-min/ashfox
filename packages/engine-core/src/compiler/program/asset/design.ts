import { freeze } from '../../../immutable';
import type { AssetDesignDecl, AssetDesignField } from '../../../project/program/asset/contract';
import { isSlotField } from '../../../project/program/asset/geometryKinds';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorkspaceCompilationClosure,
  WorkspaceCompilationFile,
} from '../../../project/workspace/closure';
import {
  ASSET_BUDGET,
  AssetBudgetAbort,
  compileAndEvaluateHirExpression,
  directNames,
  type HirIssue,
} from './ir';
import { isFillToneProperty } from './texture/palette';
import { type AssetValue } from './value';

// ── Design elaboration & direct import binding validation ────────────────────────────────────

interface DesignOwner {
  readonly file: WorkspaceCompilationFile;
  readonly declaration: AssetDesignDecl;
  readonly fields: ReadonlyMap<string, AssetDesignField>;
}

interface DesignState {
  readonly owners: Map<string, Map<string, DesignOwner>>;
  readonly direct: Map<string, Set<string>>;
  readonly nonDesign: Map<string, Set<string>>;
  readonly imports: Map<string, Map<string, string>>;
  readonly cached: Map<AssetDesignField, AssetValue | null>;
  readonly active: Set<AssetDesignField>;
  readonly issue: HirIssue;
  nodes: number;
  fields: number;
}

const designLiteral = (value: AssetValue, span: SourceSpan): ProgramExpr => {
  if (value.kind === 'number') {
    return freeze({
      kind: 'number',
      numerator: value.value.numerator,
      denominator: value.value.denominator,
      unit: value.value.unit,
      rawUnit: value.value.unit,
      text: '',
      span,
    });
  }
  if (value.kind === 'vector') {
    return freeze({
      kind: 'vector',
      values: freeze(value.values.map((c) => designLiteral(c, span))),
      span,
    });
  }
  if (value.kind === 'boolean') return freeze({ kind: 'boolean', value: value.value, span });
  if (value.kind === 'string') return freeze({ kind: 'string', value: value.value, span });
  return freeze({ kind: 'color', value: value.value, span });
};

const referenceName = (expr: ProgramExpr): string | null => {
  if (expr.kind === 'name') return expr.value;
  if (expr.kind !== 'member') return null;
  const obj = referenceName(expr.object);
  return obj === null ? null : obj + '.' + expr.member;
};

const validateDirectBindings = (
  file: WorkspaceCompilationFile,
  exportsByFile: ReadonlyMap<string, ReadonlySet<string>>,
  imports: ReadonlyMap<string, string> | undefined,
  issue: HirIssue,
): void => {
  const names = new Set(file.unit.declarations.map((d) => d.id));
  for (const item of file.unit.imports) {
    if (item.binding !== 'direct') continue;
    const target = imports?.get(item.alias);
    if (!target || !exportsByFile.get(target)?.has(item.alias)) {
      issue(
        file.identity.path,
        item.span,
        'asset.unresolved-symbol',
        'Cannot import ' + item.alias + '.',
      );
    }
    if (names.has(item.alias)) {
      issue(
        file.identity.path,
        item.span,
        'asset.duplicate-symbol',
        'Import conflicts with ' + item.alias + '.',
      );
    }
  }
};

const indexDesignDeclaration = (
  file: WorkspaceCompilationFile,
  declaration: AssetDesignDecl,
  state: DesignState,
): DesignOwner => {
  const indexed = new Map<string, AssetDesignField>();
  const members = new Set<string>();
  for (const member of [...declaration.fields, ...declaration.checks]) {
    state.fields += 1;
    if (state.fields > ASSET_BUDGET.declarations) {
      state.issue(
        file.identity.path,
        member.span,
        'asset.design-limit',
        'Design fields and checks exceed the closure budget.',
      );
      throw new AssetBudgetAbort();
    }
    if (members.has(member.id)) {
      state.issue(
        file.identity.path,
        member.span,
        'asset.design-duplicate-field',
        `Design member "${member.id}" has multiple owners.`,
      );
    }
    members.add(member.id);
  }
  for (const field of declaration.fields) indexed.set(field.id, field);
  return freeze({ file, declaration, fields: indexed });
};

const collectFileDesignOwners = (file: WorkspaceCompilationFile, state: DesignState): void => {
  const local = new Map<string, DesignOwner>();
  const nonDesign = new Set<string>();
  const names = new Set<string>();
  for (const decl of file.unit.declarations) {
    if (names.has(decl.id)) {
      state.issue(
        file.identity.path,
        decl.span,
        'asset.duplicate-symbol',
        `Symbol "${decl.id}" is declared more than once.`,
      );
    }
    names.add(decl.id);
    if (decl.kind === 'design') local.set(decl.id, indexDesignDeclaration(file, decl, state));
    else nonDesign.add(decl.id);
  }
  state.direct.set(file.identity.key, directNames(file));
  const fileImports = state.imports.get(file.identity.key);
  for (const [name, owner] of local) {
    if (fileImports?.has(name)) {
      state.issue(
        file.identity.path,
        owner.declaration.span,
        'asset.design-namespace',
        `Design "${name}" conflicts with an import alias.`,
      );
    }
  }
  state.owners.set(file.identity.key, local);
  state.nonDesign.set(file.identity.key, nonDesign);
};

const isImportedNonDesign = (
  state: DesignState,
  targetKey: string | undefined,
  segments: readonly string[],
): boolean =>
  segments.length === 2 &&
  targetKey !== undefined &&
  (state.nonDesign.get(targetKey)?.has(segments[1]!) ?? false);

const resolveDesignOwner = (
  state: DesignState,
  file: WorkspaceCompilationFile,
  segments: readonly string[],
) => {
  const local = state.owners.get(file.identity.key)?.get(segments[0]!);
  if (local !== undefined) return { owner: local, fieldIndex: 1, local: true };
  const targetKey = state.imports.get(file.identity.key)?.get(segments[0]!);
  if (targetKey && state.direct.get(file.identity.key)?.has(segments[0]!)) {
    return {
      owner: state.owners.get(targetKey)?.get(segments[0]!),
      fieldIndex: 1,
      local: false,
    };
  }
  if (isImportedNonDesign(state, targetKey, segments))
    return { owner: undefined, fieldIndex: 2, local: false };
  return {
    owner: targetKey === undefined ? undefined : state.owners.get(targetKey)?.get(segments[1]!),
    fieldIndex: 2,
    local: false,
  };
};

const lookupDesignField = (
  state: DesignState,
  file: WorkspaceCompilationFile,
  raw: string,
  span: SourceSpan,
): Readonly<{
  owner: DesignOwner;
  field: AssetDesignField;
  axis: string | null;
}> | null => {
  const segments = raw.split('.');
  const { owner, fieldIndex, local } = resolveDesignOwner(state, file, segments);
  const targetKey = state.imports.get(file.identity.key)?.get(segments[0]!);
  if (owner === undefined || (!local && !owner.declaration.exported)) {
    if (isImportedNonDesign(state, targetKey, segments)) return null;
    if (segments.length === 2 && ['x', 'y', 'z'].includes(segments[1]!) && targetKey === undefined)
      return null;
    if (segments.length > 1) {
      state.issue(
        file.identity.path,
        span,
        'asset.design-reference',
        `Cannot resolve exported design reference "${raw}".`,
      );
    }
    return null;
  }
  const field = owner.fields.get(segments[fieldIndex]!);
  const suffix = segments.slice(fieldIndex + 1);
  if (
    field === undefined ||
    suffix.length > 1 ||
    (suffix.length === 1 && !['x', 'y', 'z'].includes(suffix[0]!))
  ) {
    state.issue(
      file.identity.path,
      span,
      'asset.design-reference',
      `Design reference "${raw}" must select one declared field and optional vector axis.`,
    );
    return null;
  }
  return { owner, field, axis: suffix[0] ?? null };
};

const skipSlotSubstitution = (entry: unknown): boolean =>
  entry !== null &&
  typeof entry === 'object' &&
  (entry as { kind?: unknown }).kind === 'geometry-property' &&
  !isSlotField(String((entry as { name?: unknown }).name));

const transformDesignArray = <T>(
  state: DesignState,
  file: WorkspaceCompilationFile,
  input: readonly unknown[],
  scope: unknown,
  depth: number,
): T => {
  let changed = false;
  let out: unknown[] | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const item = input[i];
    if (isFillToneProperty(scope, item)) continue;
    const next = transformDesignValue(state, file, item, depth + 1);
    if (next !== item) {
      if (out === null) out = input.slice();
      out[i] = next;
      changed = true;
    }
  }
  if (!changed) return (Object.isFrozen(input) ? input : freeze(input.slice())) as T;
  return freeze(out!) as T;
};

const isDesignRefExpr = (
  value: object,
): value is Extract<ProgramExpr, { kind: 'name' | 'member' }> => {
  const kind = (value as { kind?: unknown }).kind;
  return kind === 'name' || kind === 'member';
};

const transformSlotStatements = (
  state: DesignState,
  file: WorkspaceCompilationFile,
  value: readonly unknown[],
  depth: number,
): unknown => {
  const mapped = value.map((stmt) =>
    skipSlotSubstitution(stmt) ? stmt : transformDesignValue(state, file, stmt, depth + 1),
  );
  return mapped.some((m, i) => m !== value[i]) ? freeze(mapped) : value;
};

const transformDesignRecord = <T>(
  state: DesignState,
  file: WorkspaceCompilationFile,
  input: Record<string, unknown>,
  depth: number,
): T => {
  let out: Record<string, unknown> | null = null;
  const skipVariants = input.kind === 'geometry-block' && input.keyword === 'expression_slot';
  for (const key of Object.keys(input)) {
    const value = input[key];
    const next =
      skipVariants && key === 'statements' && Array.isArray(value)
        ? transformSlotStatements(state, file, value, depth)
        : key === 'span'
          ? value
          : transformDesignValue(state, file, value, depth + 1, input.kind);
    if (next === value) continue;
    out ??= { ...input };
    out[key] = next;
  }
  return (
    out === null ? (Object.isFrozen(input) ? input : freeze({ ...input })) : freeze(out)
  ) as T;
};

const resolveDesignRefExpr = (
  state: DesignState,
  file: WorkspaceCompilationFile,
  expr: ProgramExpr,
): ProgramExpr | null => {
  const name = referenceName(expr);
  if (name === null || name.indexOf('.') < 0) return null;
  const target = lookupDesignField(state, file, name, expr.span);
  if (target === null) return null;
  const value = evaluateDesignField(state, target.owner, target.field);
  if (value === null) return null;
  if (target.axis === null) return designLiteral(value, expr.span);
  const index = target.axis === 'x' ? 0 : target.axis === 'y' ? 1 : 2;
  if (value.kind !== 'vector' || value.values[index] === undefined) {
    state.issue(
      file.identity.path,
      expr.span,
      'asset.design-axis',
      `Design reference "${name}" selects an unavailable vector axis.`,
    );
    return null;
  }
  return designLiteral(value.values[index]!, expr.span);
};

const transformDesignValue = <T>(
  state: DesignState,
  file: WorkspaceCompilationFile,
  input: T,
  depth = 0,
  scope?: unknown,
): T => {
  state.nodes += 1;
  if (state.nodes > ASSET_BUDGET.treeNodes * 16 || depth > 128) {
    state.issue(
      file.identity.path,
      file.unit.span,
      'asset.design-limit',
      'Design elaboration exceeds the semantic traversal budget.',
    );
    throw new AssetBudgetAbort();
  }
  if (input === null || typeof input !== 'object') return input;
  if (Array.isArray(input)) return transformDesignArray<T>(state, file, input, scope, depth);
  if (isDesignRefExpr(input)) {
    const replacement = resolveDesignRefExpr(state, file, input);
    if (replacement !== null) return replacement as T;
  }
  return transformDesignRecord<T>(state, file, input as Record<string, unknown>, depth);
};

const evaluateDesignField = (
  state: DesignState,
  owner: DesignOwner,
  field: AssetDesignField,
): AssetValue | null => {
  if (state.cached.has(field)) return state.cached.get(field)!;
  if (state.active.has(field)) {
    state.issue(
      owner.file.identity.path,
      field.span,
      'asset.design-cycle',
      `Design field "${owner.declaration.id}.${field.id}" has a cyclic dependency.`,
    );
    return null;
  }
  if (state.active.size >= 128) {
    state.issue(
      owner.file.identity.path,
      field.span,
      'asset.design-limit',
      'Design dependency depth exceeds 128 fields.',
    );
    throw new AssetBudgetAbort();
  }
  state.active.add(field);
  const expr = transformDesignValue(state, owner.file, field.value);
  const value = compileAndEvaluateHirExpression(
    expr,
    field.type,
    new Map(),
    new Map(),
    owner.file.identity.path,
    state.issue,
  );
  state.active.delete(field);
  state.cached.set(field, value);
  return value;
};

const evaluateOwnerDesigns = (state: DesignState, owner: DesignOwner): void => {
  for (const field of owner.fields.values()) evaluateDesignField(state, owner, field);
  for (const check of owner.declaration.checks) {
    const value = compileAndEvaluateHirExpression(
      transformDesignValue(state, owner.file, check.value),
      'bool',
      new Map(),
      new Map(),
      owner.file.identity.path,
      state.issue,
    );
    if (value?.kind === 'boolean' && !value.value) {
      state.issue(
        owner.file.identity.path,
        check.span,
        'asset.design-check',
        `Design check "${owner.declaration.id}.${check.id}" failed.`,
      );
    }
  }
};

const elaborateClosureFile = (
  state: DesignState,
  file: WorkspaceCompilationFile,
): WorkspaceCompilationFile => {
  const declarations = file.unit.declarations.filter((d) => d.kind !== 'design');
  const designs = state.owners.get(file.identity.key)!;
  const imports = state.imports.get(file.identity.key) ?? new Map();
  for (const decl of declarations) {
    if (decl.kind !== 'component') continue;
    for (const binding of [...decl.parameters, ...decl.ports]) {
      if (designs.has(binding.id) || imports.has(binding.id)) {
        state.issue(
          file.identity.path,
          binding.span,
          'asset.design-namespace',
          `Component binding "${binding.id}" conflicts with a design or import namespace.`,
        );
      }
    }
  }
  return freeze({
    ...file,
    unit: freeze({
      ...file.unit,
      declarations: freeze(declarations.map((d) => transformDesignValue(state, file, d))),
    }),
  });
};

export const elaborateAssetDesigns = (
  closure: WorkspaceCompilationClosure,
  issue: HirIssue,
): WorkspaceCompilationClosure => {
  const exportsByFile = new Map(
    closure.files.map((f) => [f.identity.key, new Set(f.exportedNames)]),
  );
  const imports = new Map<string, Map<string, string>>();
  for (const edge of closure.imports) {
    const aliases = imports.get(edge.importer.key) ?? new Map<string, string>();
    aliases.set(edge.alias, edge.target.key);
    imports.set(edge.importer.key, aliases);
  }
  const state: DesignState = {
    owners: new Map(),
    direct: new Map(),
    nonDesign: new Map(),
    imports,
    cached: new Map(),
    active: new Set(),
    issue,
    nodes: 0,
    fields: 0,
  };
  for (const file of closure.files) collectFileDesignOwners(file, state);
  for (const file of closure.files)
    validateDirectBindings(file, exportsByFile, imports.get(file.identity.key), issue);
  for (const local of state.owners.values())
    for (const owner of local.values()) evaluateOwnerDesigns(state, owner);
  const elaborated = closure.files.map((file) => elaborateClosureFile(state, file));
  const root = elaborated.find((file) => file.identity.key === closure.root.identity.key);
  if (root === undefined || !exportsByFile.has(root.identity.key))
    throw new TypeError('Design closure omitted root.');
  return freeze({ ...closure, files: freeze(elaborated), root });
};
