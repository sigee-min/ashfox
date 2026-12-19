import type { AssetDesignDecl, AssetDesignField } from '../../../../project/program/asset/contract';
import { isSlotField } from '../../../../project/program/asset/geometryKinds';
import type { ProgramExpr } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import type { WorkspaceCompilationFile } from '../../../../project/workspace/closure';
import { ASSET_BUDGET, AssetBudgetAbort, type AssetIssue } from '../ir';
import { isFillToneProperty } from '../textureRaster';
import { dottedExprName, type AssetValue } from '../value';
import {
  AXES,
  evalConst,
  importedState,
  isAxis,
  uniqueSet,
  type BuildState,
  type DesignOwner,
} from './scope';

interface DesignEvalState {
  readonly states: ReadonlyMap<string, BuildState>;
  readonly cached: Map<AssetDesignField, AssetValue | null>;
  readonly active: Set<AssetDesignField>;
  readonly issue: AssetIssue;
  nodes: number;
}

const designLiteral = (value: AssetValue, span: SourceSpan): ProgramExpr => {
  if (value.kind === 'number')
    return {
      kind: 'number',
      numerator: value.value.numerator,
      denominator: value.value.denominator,
      unit: value.value.unit,
      rawUnit: value.value.unit,
      text: '',
      span,
    };
  if (value.kind === 'vector')
    return { kind: 'vector', values: value.values.map((c) => designLiteral(c, span)), span };
  return { kind: value.kind, value: value.value, span } as ProgramExpr;
};

export const indexDesignDecl = (
  file: WorkspaceCompilationFile,
  decl: AssetDesignDecl,
  budget: { fields: number },
  issue: AssetIssue,
): DesignOwner => {
  const members = new Set<string>();
  for (const m of [...decl.fields, ...decl.checks]) {
    if (++budget.fields > ASSET_BUDGET.declarations) {
      issue(
        file.identity.path,
        m.span,
        'asset.design-limit',
        'Design fields and checks exceed the closure budget.',
      );
      throw new AssetBudgetAbort();
    }
    uniqueSet(members, m.id, () =>
      issue(
        file.identity.path,
        m.span,
        'asset.design-duplicate-field',
        `Design member "${m.id}" has multiple owners.`,
      ),
    );
  }
  return { file, declaration: decl, fields: new Map(decl.fields.map((f) => [f.id, f])) };
};

const resolveDesignRefExpr = (
  state: DesignEvalState,
  ownerState: BuildState,
  expr: ProgramExpr,
): ProgramExpr | null => {
  const raw = dottedExprName(expr);
  if (raw === null || !raw.includes('.')) return null;
  const segments = raw.split('.');
  const head = segments[0]!;
  let owner = ownerState.designs.get(head);
  let fieldIndex = 1;
  const local = owner !== undefined;
  let target: BuildState | undefined;
  if (!local) {
    target = importedState(state.states, ownerState, head);
    if (target && ownerState.direct.has(head)) owner = target.designs.get(head);
    else {
      fieldIndex = 2;
      owner =
        segments.length === 2 && target?.symbols.has(segments[1]!)
          ? undefined
          : target?.designs.get(segments[1]!);
    }
  }
  if (owner === undefined || (!local && !owner.declaration.exported)) {
    const isSymbolOrAxis =
      segments.length === 2 &&
      (target?.symbols.has(segments[1]!) || (target === undefined && isAxis(segments[1])));
    if (!isSymbolOrAxis && segments.length > 1)
      state.issue(
        ownerState.path,
        expr.span,
        'asset.design-reference',
        `Cannot resolve exported design reference "${raw}".`,
      );
    return null;
  }
  const field = owner.fields.get(segments[fieldIndex]!);
  const suffix = segments.slice(fieldIndex + 1);
  if (field === undefined || suffix.length > 1 || (suffix.length === 1 && !isAxis(suffix[0]))) {
    state.issue(
      ownerState.path,
      expr.span,
      'asset.design-reference',
      `Design reference "${raw}" must select one declared field and optional vector axis.`,
    );
    return null;
  }
  const value = evaluateDesignField(state, owner, field);
  if (value === null) return null;
  const axis = suffix[0];
  if (!isAxis(axis)) return designLiteral(value, expr.span);
  const idx = AXES.indexOf(axis);
  if (value.kind !== 'vector' || value.values[idx] === undefined) {
    state.issue(
      ownerState.path,
      expr.span,
      'asset.design-axis',
      `Design reference "${raw}" selects an unavailable vector axis.`,
    );
    return null;
  }
  return designLiteral(value.values[idx]!, expr.span);
};

const transformDesignValue = <T>(
  state: DesignEvalState,
  ownerState: BuildState,
  input: T,
  depth = 0,
  scope?: unknown,
  skipSlot = false,
): T => {
  if (++state.nodes > ASSET_BUDGET.treeNodes * 16 || depth > 128) {
    state.issue(
      ownerState.path,
      ownerState.file.unit.span,
      'asset.design-limit',
      'Design elaboration exceeds the semantic traversal budget.',
    );
    throw new AssetBudgetAbort();
  }
  if (input === null || typeof input !== 'object') return input;
  if (Array.isArray(input)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < input.length; i += 1) {
      const item = input[i];
      if (
        isFillToneProperty(scope, item) ||
        (skipSlot &&
          item !== null &&
          typeof item === 'object' &&
          (item as { kind?: unknown }).kind === 'geometry-property' &&
          !isSlotField(String((item as { name?: unknown }).name)))
      )
        continue;
      const next = transformDesignValue(state, ownerState, item, depth + 1);
      if (next !== item) {
        out ??= input.slice();
        out[i] = next;
      }
    }
    return (out ?? input) as T;
  }
  const isRef = (v: object): v is Extract<ProgramExpr, { kind: 'name' | 'member' }> => {
    const kind = (v as { kind?: unknown }).kind;
    return kind === 'name' || kind === 'member';
  };
  if (isRef(input)) {
    const replacement = resolveDesignRefExpr(state, ownerState, input);
    if (replacement !== null) return replacement as T;
  }
  const rec = input as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  const isSlot = rec.kind === 'geometry-block' && rec.keyword === 'expression_slot';
  for (const key of Object.keys(rec)) {
    if (key === 'span') continue;
    const value = rec[key];
    const next =
      isSlot && key === 'statements' && Array.isArray(value)
        ? transformDesignValue(state, ownerState, value, depth, undefined, true)
        : transformDesignValue(state, ownerState, value, depth + 1, rec.kind);
    if (next === value) continue;
    out ??= { ...rec };
    out[key] = next;
  }
  return (out ?? input) as T;
};

const evaluateDesignField = (
  state: DesignEvalState,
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
  const ownerState = state.states.get(owner.file.identity.key)!;
  const value = evalConst(
    transformDesignValue(state, ownerState, field.value),
    field.type,
    ownerState.path,
    state.issue,
  );
  state.active.delete(field);
  state.cached.set(field, value);
  return value;
};

const elaborateModuleDecls = (ds: DesignEvalState, os: BuildState): void => {
  for (const [id, entry] of os.symbols) {
    const decl = entry.declaration;
    if (decl.kind === 'component')
      for (const b of [...decl.parameters, ...decl.ports])
        if (os.designs.has(b.id) || os.imports.has(b.id))
          ds.issue(
            os.path,
            b.span,
            'asset.design-namespace',
            `Component binding "${b.id}" conflicts with a design or import namespace.`,
          );
    const nextDecl = transformDesignValue(ds, os, decl);
    if (nextDecl === decl) continue;
    const nextEntry = { ...entry, declaration: nextDecl };
    os.symbols.set(id, nextEntry);
    if (nextDecl.exported) os.exports.set(id, nextEntry);
  }
};

export const resolveClosureDesigns = (
  states: ReadonlyMap<string, BuildState>,
  issue: AssetIssue,
): void => {
  for (const os of states.values()) {
    for (const item of os.file.unit.imports) {
      if (item.binding !== 'direct') continue;
      const target = importedState(states, os, item.alias);
      if (
        !target ||
        (!target.exports.has(item.alias) &&
          target.designs.get(item.alias)?.declaration.exported !== true)
      )
        issue(os.path, item.span, 'asset.unresolved-symbol', `Cannot import ${item.alias}.`);
      if (os.symbols.has(item.alias) || os.designs.has(item.alias))
        issue(os.path, item.span, 'asset.duplicate-symbol', `Import conflicts with ${item.alias}.`);
    }
  }
  const ds: DesignEvalState = { states, cached: new Map(), active: new Set(), issue, nodes: 0 };
  for (const os of states.values()) {
    for (const owner of os.designs.values()) {
      for (const field of owner.fields.values()) evaluateDesignField(ds, owner, field);
      for (const check of owner.declaration.checks) {
        const val = evalConst(transformDesignValue(ds, os, check.value), 'bool', os.path, ds.issue);
        if (val?.kind === 'boolean' && !val.value)
          ds.issue(
            os.path,
            check.span,
            'asset.design-check',
            `Design check "${owner.declaration.id}.${check.id}" failed.`,
          );
      }
    }
  }
  for (const os of states.values()) elaborateModuleDecls(ds, os);
};
