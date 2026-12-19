import { compareText, type DiagnosticDetails } from '@ashfox/internal-contracts';
import type {
  AssetDeclaration,
  AssetDesignDecl,
  AssetDesignField,
  AssetFrameDecl,
  AssetPropertyDecl,
  AssetQualifiedName,
  AssetValueType,
} from '../../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import type { WorkspaceCompilationFile } from '../../../../project/workspace/closure';
import {
  createExactFrame,
  exactUnitVector,
  exactZeroUnitVector,
  identityTypedFrame,
  nullRecord,
  toFloat,
  type AssetExactUnitVector,
  type AssetIssue,
  type AssetSignedAxis,
  type AssetSignedCoordinate,
  type AssetSymbolId,
  type AssetSymbolKind,
  type TypedAssetAssembly,
  type TypedComponent,
  type TypedFrame,
  type TypedMotion,
  type TypedRigContract,
  type TypedSkeleton,
  type TypedSocketContract,
  type TypedSurface,
  type TypedSurfaceContract,
} from '../ir';
import {
  evaluateAssetExpression,
  type AssetNumberValue,
  type AssetScalarValueType,
  type AssetValue,
} from '../value';

type ScalarCandidates = readonly [AssetScalarValueType, ...AssetScalarValueType[]];
type Vec3Type = Extract<AssetValueType, 'vec3<unit>' | 'vec3<ratio>' | 'vec3<degree>'>;
type ScopeIssue = (
  span: SourceSpan,
  code: string,
  msg: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;

export interface AssemblyEntry {
  readonly symbol: AssetSymbolId;
  readonly declaration: AssetDeclaration;
  readonly path: string;
}

export interface DesignOwner {
  readonly file: WorkspaceCompilationFile;
  readonly declaration: AssetDesignDecl;
  readonly fields: ReadonlyMap<string, AssetDesignField>;
}

export interface BuildState {
  readonly path: string;
  readonly file: WorkspaceCompilationFile;
  readonly imports: ReadonlyMap<string, string>;
  readonly direct: ReadonlySet<string>;
  readonly symbols: Map<string, AssemblyEntry>;
  readonly exports: Map<string, AssemblyEntry>;
  readonly designs: ReadonlyMap<string, DesignOwner>;
}

export interface HirTables {
  readonly socketContracts: Record<string, TypedSocketContract>;
  readonly rigs: Record<string, TypedRigContract>;
  readonly skeletons: Record<string, TypedSkeleton>;
  readonly surfaceContracts: Record<string, TypedSurfaceContract>;
  readonly surfaces: Record<string, TypedSurface>;
  readonly components: Record<string, TypedComponent>;
  readonly motions: Record<string, TypedMotion>;
  readonly assets: Record<string, TypedAssetAssembly>;
}

export interface AssemblyContext {
  readonly issue: AssetIssue;
  readonly errorCount: () => number;
  readonly resolve: (
    state: BuildState,
    name: AssetQualifiedName,
    expected?: AssetSymbolKind,
  ) => AssemblyEntry | null;
  readonly chargeTree: (path: string, span: SourceSpan, count: number) => void;
  readonly tables: HirTables;
}

export interface LowerScope {
  readonly context: AssemblyContext;
  readonly state: BuildState;
  readonly path: string;
  readonly tables: HirTables;
  readonly issue: ScopeIssue;
  readonly fail: (...args: Parameters<ScopeIssue>) => null;
  readonly unique: (
    seen: Set<string>,
    id: string,
    span: SourceSpan,
    code: string,
    msg: string,
  ) => boolean;
  readonly resolve: (name: AssetQualifiedName, expected?: AssetSymbolKind) => AssemblyEntry | null;
  readonly resolveIn: <T>(
    ref: AssetQualifiedName,
    kind: AssetSymbolKind,
    table: Readonly<Record<string, T>>,
    missingMsg: string,
  ) => Readonly<{ entry: AssemblyEntry; value: T }> | null;
  readonly eval: (expr: ProgramExpr, type: AssetValueType) => AssetValue | null;
  readonly num: (expr: ProgramExpr, type: AssetValueType) => AssetNumberValue | null;
  readonly scalar: (expr: ProgramExpr, type: AssetValueType) => number | null;
  readonly optScalar: (
    prop: AssetPropertyDecl | undefined,
    types: ScalarCandidates,
  ) => number | undefined;
  readonly vec3: (
    expr: ProgramExpr,
    type: Vec3Type,
  ) => readonly [number, number, number] | undefined;
  readonly frame: (
    decl: AssetFrameDecl | null,
    handedness: 'right' | 'left',
    span: SourceSpan,
    origin?: ProgramExpr | null,
  ) => TypedFrame | null;
}

export type PropFieldSpec =
  | readonly [string, string, 'scalar', ScalarCandidates, number?]
  | readonly [string, string, 'vec3', Vec3Type, (readonly [number, number, number])?]
  | readonly [string, string, 'axis', ('x' | 'y' | 'z')?];

export const EMPTY_ENV: ReadonlyMap<string, never> = new Map<string, never>();
export const nameValue = (expr: ProgramExpr | undefined): string | null =>
  expr?.kind === 'name' ? expr.value : null;
export const matchName = <T extends string>(
  expr: ProgramExpr | undefined,
  allowed: readonly T[],
): T | null => {
  const name = nameValue(expr);
  return name === null ? null : (allowed.find((v) => v === name) ?? null);
};
export const exactInt = (val: AssetValue | null, type?: AssetValueType): bigint | null =>
  val?.kind === 'number' &&
  (type === undefined || val.type === type) &&
  val.value.denominator === 1n
    ? val.value.numerator
    : null;
export const localSeg = (ref: AssetQualifiedName | null): string | null =>
  ref && ref.segments.length === 1 ? ref.segments[0]! : null;

export const importedState = (
  states: ReadonlyMap<string, BuildState>,
  state: BuildState,
  head: string,
): BuildState | undefined => {
  const targetKey = state.imports.get(head);
  return targetKey === undefined ? undefined : states.get(targetKey);
};

export const resolveAssemblySymbol = (
  states: ReadonlyMap<string, BuildState>,
  issue: AssetIssue,
  state: BuildState,
  name: AssetQualifiedName,
  expected?: AssetSymbolKind,
): AssemblyEntry | null => {
  const head = name.segments[0]!;
  const direct = state.direct.has(head);
  const entry =
    name.segments.length === 1 && !direct
      ? state.symbols.get(head)
      : name.segments.length === (direct ? 1 : 2)
        ? importedState(states, state, head)?.exports.get(name.segments.at(-1)!)
        : undefined;
  if (!entry)
    return (
      issue(
        state.path,
        name.span,
        'asset.unresolved-symbol',
        `Cannot resolve nominal symbol "${name.segments.join('.')}".`,
      ),
      null
    );
  if (expected !== undefined && entry.symbol.kind !== expected)
    return (
      issue(
        state.path,
        name.span,
        'asset.symbol-kind',
        `Symbol "${name.segments.join('.')}" is ${entry.symbol.kind}, expected ${expected}.`,
      ),
      null
    );
  return entry;
};

export const reportValueDiags = (
  diagnostics: readonly {
    readonly span: SourceSpan;
    readonly code: string;
    readonly message: string;
  }[],
  path: string,
  issue: AssetIssue,
  overrideSpan?: SourceSpan,
): void => {
  for (const item of diagnostics) issue(path, overrideSpan ?? item.span, item.code, item.message);
};

export const evalConst = (
  expr: ProgramExpr,
  type: AssetValueType,
  path: string,
  issue: AssetIssue,
): AssetValue | null => {
  const res = evaluateAssetExpression(expr, EMPTY_ENV, type);
  if (res.ok) return res.value;
  reportValueDiags(res.diagnostics, path, issue);
  return null;
};

export const uniqueSet = (seen: Set<string>, id: string, onDup: () => void): boolean => {
  if (seen.has(id)) return (onDup(), false);
  seen.add(id);
  return true;
};

const FRAME_FIELDS = new Set(['at', 'x_axis', 'y_axis', 'z_axis']);
export const AXES = ['x', 'y', 'z'] as const;
export const isAxis = (seg: string | undefined): seg is (typeof AXES)[number] =>
  seg === 'x' || seg === 'y' || seg === 'z';

const readFrameAxis = (
  s: LowerScope,
  expr: ProgramExpr | undefined,
  ownerSpan: SourceSpan,
): AssetSignedAxis | null => {
  if (expr?.kind !== 'vector' || expr.values.length !== 3)
    return s.fail(
      expr?.span ?? ownerSpan,
      'asset.invalid-frame',
      'Frame axes require exact three-component signed integer vectors.',
    );
  const values: AssetSignedCoordinate[] = [];
  for (const comp of expr.values) {
    const n = exactInt(s.eval(comp, 'integer'), 'integer');
    const coord: AssetSignedCoordinate | null = n === -1n ? -1 : n === 0n ? 0 : n === 1n ? 1 : null;
    if (coord === null)
      s.issue(
        comp.span,
        'asset.invalid-frame',
        'Frame axes require exact coordinates from -1, 0, or 1.',
      );
    else values.push(coord);
  }
  return values.length === 3 ? ([values[0]!, values[1]!, values[2]!] as AssetSignedAxis) : null;
};

const readFrameOrigin = (
  s: LowerScope,
  expr: ProgramExpr | undefined,
): AssetExactUnitVector | null => {
  if (expr === undefined) return exactZeroUnitVector();
  const val = s.eval(expr, 'vec3<unit>');
  return val === null
    ? null
    : (exactUnitVector(val) ??
        s.fail(expr.span, 'asset.invalid-frame', 'Frame origin requires an exact vec3<unit>.'));
};

const buildTypedFrame = (
  s: LowerScope,
  decl: AssetFrameDecl | null,
  explicitOrigin: ProgramExpr | null,
  required: boolean,
  ownerSpan: SourceSpan,
  handedness: 'right' | 'left',
): TypedFrame | null => {
  if (decl === null) {
    if (required)
      return s.fail(
        ownerSpan,
        'asset.missing-frame',
        'This declaration requires an explicit frame.',
      );
    if (explicitOrigin === null) return identityTypedFrame();
    const o = readFrameOrigin(s, explicitOrigin);
    return o ? { ...identityTypedFrame(), origin: o } : null;
  }
  const props = new Map<string, AssetFrameDecl['properties'][number]>();
  for (const prop of decl.properties) {
    if (props.has(prop.name))
      s.issue(
        prop.span,
        'asset.duplicate-frame-field',
        `Frame field "${prop.name}" is declared more than once.`,
      );
    else props.set(prop.name, prop);
    if (!FRAME_FIELDS.has(prop.name))
      s.issue(
        prop.span,
        'asset.invalid-frame',
        'Frames only accept at, x_axis, y_axis, and z_axis fields.',
      );
  }
  if (explicitOrigin !== null && props.has('at'))
    return s.fail(
      props.get('at')!.span,
      'asset.duplicate-frame-origin',
      'A frame cannot combine a separate origin with a frame origin.',
    );
  const [x, y, z] = AXES.map((k) => readFrameAxis(s, props.get(`${k}_axis`)?.value, decl.span));
  const o = readFrameOrigin(s, explicitOrigin ?? props.get('at')?.value);
  if (!x || !y || !z || !o) return null;
  return (
    createExactFrame(o, x, y, z, handedness === 'right' ? 1 : -1) ??
    s.fail(
      decl.span,
      'asset.invalid-frame',
      'Frame axes must be signed orthonormal axes with the declared handedness.',
    )
  );
};

export const createLowerScope = (context: AssemblyContext, state: BuildState): LowerScope => {
  const { path } = state;
  const issue: LowerScope['issue'] = (span, code, msg, hint, details) =>
    context.issue(path, span, code, msg, hint, details);
  const evalVal = (expr: ProgramExpr, type: AssetValueType) =>
    evalConst(expr, type, path, context.issue);
  const num = (expr: ProgramExpr, type: AssetValueType) => {
    const val = evalVal(expr, type);
    return val?.kind === 'number' ? val : null;
  };
  const scope: LowerScope = {
    context,
    state,
    path,
    tables: context.tables,
    issue,
    fail: (span, code, msg, hint, details) => (issue(span, code, msg, hint, details), null),
    unique: (seen, id, span, code, msg) => uniqueSet(seen, id, () => issue(span, code, msg)),
    resolve: (name, expected) => context.resolve(state, name, expected),
    resolveIn: (ref, kind, table, missingMsg) => {
      const entry = context.resolve(state, ref, kind);
      if (!entry) return null;
      const value = table[entry.symbol.key];
      return value !== undefined
        ? { entry, value }
        : scope.fail(ref.span, 'asset.internal-reference', missingMsg);
    },
    eval: evalVal,
    num,
    scalar: (expr, type) => {
      const val = num(expr, type);
      return val ? toFloat(val) : null;
    },
    optScalar: (prop, types) => {
      if (!prop) return undefined;
      let first: Parameters<AssetIssue> | undefined;
      for (const type of types) {
        const val = evalConst(prop.value, type, path, (...args) => {
          first ??= args;
        });
        if (val?.kind === 'number') return toFloat(val);
      }
      if (first) context.issue(...first);
      return undefined;
    },
    vec3: (expr, type) => {
      const val = evalVal(expr, type);
      return val?.kind === 'vector' && val.values.length === 3
        ? ([toFloat(val.values[0]!), toFloat(val.values[1]!), toFloat(val.values[2]!)] as const)
        : undefined;
    },
    frame: (decl, handedness, span, origin = null) =>
      buildTypedFrame(scope, decl, origin, handedness === 'left', span, handedness),
  };
  return scope;
};

export const readRigContract = (s: LowerScope, ref: AssetQualifiedName) =>
  s.resolveIn(
    ref,
    'rig-contract',
    s.tables.rigs,
    'Resolved rig contract is missing from the typed HIR index.',
  );

export const propMap = (props: readonly AssetPropertyDecl[]) =>
  new Map(props.map((p) => [p.name, p]));

export const readProps = (
  s: LowerScope,
  map: ReadonlyMap<string, AssetPropertyDecl>,
  specs: readonly PropFieldSpec[],
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const spec of specs) {
    const p = map.get(spec[0]);
    let val: unknown;
    if (spec[2] === 'scalar') val = s.optScalar(p, spec[3]) ?? spec[4];
    else if (spec[2] === 'vec3') val = (p ? s.vec3(p.value, spec[3]) : undefined) ?? spec[4];
    else {
      const v = matchName(p?.value, AXES);
      if (p && v === null)
        s.issue(
          p.value.span,
          'asset.invalid-property',
          `Property "${spec[0]}" must be one of x, y, or z.`,
        );
      else val = v ?? spec[3];
    }
    if (val !== undefined) out[spec[1]] = val;
  }
  return out;
};

export const collectRecord = <Item extends { readonly id: string; readonly span: SourceSpan }, Out>(
  s: LowerScope,
  items: readonly Item[],
  dupCode: string,
  dupMsg: (id: string) => string,
  build: (item: Item) => Out | null,
): Record<string, Out> => {
  const out = nullRecord<Out>();
  for (const item of items) {
    if (out[item.id] !== undefined) s.issue(item.span, dupCode, dupMsg(item.id));
    const built = build(item);
    if (built !== null) out[item.id] = built;
  }
  return out;
};

export const sortedRecord = <T>(
  entries: Iterable<readonly [string, T]>,
): Readonly<Record<string, T>> => {
  const out = nullRecord<T>();
  for (const [k, v] of [...entries].sort(([a], [b]) => compareText(a, b))) out[k] = v;
  return out;
};
