import { choices } from '@ashfox/internal-contracts';
import type {
  AssetComponentDecl,
  AssetGeometryBlock,
  AssetGeometryProperty,
  AssetGeometrySurfaceBind,
  AssetSurfaceContractDecl,
  AssetSurfaceDecl,
  AssetValueType,
} from '../../../../project/program/asset/contract';
import { geometryKinds } from '../../../../project/program/asset/geometryKinds';
import {
  NEUTRAL_GRAIN,
  type ChartBody,
  type GrainRecipe,
  type ProgramChartStatement,
  type ProgramExpr,
  type ProgramProperty,
  type ProgramTextureChart,
  type ProgramTextureStatement,
  type SourceChart,
} from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { docsHint } from '../../../../project/source/suggest';
import {
  nullRecord,
  withStyleSources,
  type AssetSymbolKind,
  type AssetTexelValue,
  type AssetUnloweredTextureSource,
  type TypedComponent,
  type TypedGeometryBlock,
  type TypedGeometryPayload,
  type TypedGeometryStatement,
  type TypedJointBinding,
  type TypedPort,
  type TypedSocketBinding,
  type TypedSurface,
  type TypedSurfaceContract,
} from '../ir';
import {
  checkAssetExpression,
  exprChildren,
  type AssetExpressionTypeEnvironment,
  type AssetValue,
} from '../value';
import {
  collectRecord,
  dupMsg,
  exactInt,
  reportValueDiags,
  type AssemblyContext,
  type AssemblyEntry,
  type BuildState,
  type LowerScope,
} from './scope';

// ── Styles, surface contracts & concrete surfaces ────────────────────────────────────────────

type ChartStatements = ChartBody['statements'];
type StyleAlgorithm = ChartBody['removals'][number];
interface StyleBody {
  readonly statements: ChartStatements;
  readonly patterns: ReadonlySet<StyleAlgorithm>;
  readonly weight: number;
  readonly depth: number;
}
interface ChartResolver {
  readonly resolve: (state: BuildState, chart: SourceChart) => ProgramTextureChart;
  readonly stylePath: AssetUnloweredTextureSource['stylePath'];
}

const stmtWeight = (s: ProgramChartStatement): number =>
  s.kind === 'face'
    ? s.statements.reduce((sum, c) => sum + stmtWeight(c), 1)
    : s.kind === 'pattern' || s.kind === 'stamp'
      ? 1 + s.properties.length
      : s.kind === 'mask' && s.source.kind === 'inline'
        ? 1 + s.source.shapes.length
        : 1;

const stmtKey = (s: ProgramChartStatement) =>
  s.kind === 'property'
    ? s.name
    : s.kind === 'pattern'
      ? s.algorithm
      : s.kind === 'face'
        ? s.direction
        : s.kind === 'mask' || s.kind === 'grain'
          ? s.kind
          : s;

const mergeStyleBody = (
  base: StyleBody,
  body: ChartBody,
  charge: (count: number) => void,
): ChartStatements => {
  if (!base.statements.length) return body.statements;
  const removals = body.removals.length ? new Set(body.removals) : null;
  if (!body.statements.length && !(removals && [...removals].some((a) => base.patterns.has(a))))
    return base.statements;
  charge(base.weight + body.statements.length);
  const overrides = new Map(body.statements.map((s) => [stmtKey(s), s]));
  const result: ProgramChartStatement[] = [];
  const replaced = new Set<ReturnType<typeof stmtKey>>();
  for (const inh of base.statements) {
    if (inh.kind === 'pattern' && removals?.has(inh.algorithm)) continue;
    const id = stmtKey(inh);
    const next = overrides.get(id);
    if (next?.kind === 'mask') continue;
    if (!next) result.push(inh);
    else if (!replaced.has(id)) {
      result.push(next);
      replaced.add(id);
    }
  }
  for (const own of body.statements) if (!replaced.has(stmtKey(own))) result.push(own);
  return result;
};

const indexStyleSources = (
  sources: WeakMap<SourceSpan, string>,
  path: string,
  stmts: readonly ProgramChartStatement[],
): void => {
  const markExpr = (expr: ProgramExpr): void => {
    sources.set(expr.span, path);
    for (const child of exprChildren(expr)) markExpr(child);
  };
  for (const item of stmts) {
    sources.set(item.span, path);
    if (item.kind === 'property') markExpr(item.value);
    else if (item.kind === 'face') indexStyleSources(sources, path, item.statements);
    else if (item.kind === 'pattern' || item.kind === 'stamp') {
      for (const p of item.properties) {
        sources.set(p.span, path);
        markExpr(p.value);
      }
    }
  }
};

const resolveGrain = (
  context: AssemblyContext,
  state: BuildState,
  value: ProgramExpr,
): GrainRecipe | null => {
  if (value.kind !== 'name') {
    context.issue(
      state.path,
      value.span,
      'asset.texture.invalid-grain',
      'Grain must name a grain resource or none.',
    );
    return null;
  }
  if (value.value === 'none') return NEUTRAL_GRAIN;
  const declaration = context.resolve(
    state,
    { kind: 'qualified-name', segments: value.value.split('.'), span: value.span },
    'grain',
  )?.declaration;
  return declaration?.kind === 'grain' ? declaration.recipe : null;
};

const bindGrain = (
  context: AssemblyContext,
  state: BuildState,
  statement: ProgramChartStatement,
): ProgramChartStatement => {
  if (statement.kind === 'face') {
    const statements = statement.statements.map((s) => bindGrain(context, state, s));
    return statements.some((s, i) => s !== statement.statements[i])
      ? { ...statement, statements }
      : statement;
  }
  if (statement.kind !== 'property' || statement.name !== 'grain') return statement;
  const { value, span } = statement;
  return { kind: 'grain', value, recipe: resolveGrain(context, state, value), seed: null, span };
};

const bindGrainStatement = (
  context: AssemblyContext,
  state: BuildState,
  statement: ProgramTextureStatement,
): ProgramTextureStatement =>
  statement.kind === 'grain'
    ? { ...statement, recipe: resolveGrain(context, state, statement.value) }
    : statement;

const bindBodyReferences = (
  context: AssemblyContext,
  state: BuildState,
  body: ChartBody,
): ChartBody => {
  let maskCount = 0;
  const statements = body.statements.map((statement): ProgramChartStatement => {
    if (statement.kind !== 'mask') return bindGrain(context, state, statement);
    if (++maskCount === 2)
      context.issue(
        state.path,
        statement.span,
        'asset.chart-coverage-mismatch',
        'A chart or style may declare a mask only once.',
      );
    if (statement.source.kind === 'inline') return statement;
    const declaration = context.resolve(state, statement.source, 'mask')?.declaration;
    return declaration?.kind === 'mask'
      ? { ...statement, source: { kind: 'inline', shapes: declaration.shapes } }
      : statement;
  });
  return statements.some((s, i) => s !== body.statements[i]) ? { ...body, statements } : body;
};

const buildStyleBody = (statements: ChartStatements, depth: number): StyleBody => {
  let weight = 0;
  const patterns = new Set<StyleAlgorithm>();
  for (const s of statements) {
    weight += stmtWeight(s);
    if (s.kind === 'pattern') patterns.add(s.algorithm);
  }
  return { statements, patterns, weight, depth };
};

export const resolveStyles = (
  context: AssemblyContext,
  states: ReadonlyMap<string, BuildState>,
  styles: readonly { entry: AssemblyEntry }[],
): ChartResolver => {
  const sources = new WeakMap<SourceSpan, string>();
  const cache = new Map<AssemblyEntry, StyleBody>();
  const active = new Set<AssemblyEntry>();
  const visit = (entry: AssemblyEntry): StyleBody | null => {
    const style = entry.declaration;
    if (style.kind !== 'style') return null;
    if (active.has(entry)) {
      context.issue(
        entry.path,
        style.span,
        'asset.style-cycle',
        'Style inheritance contains a cycle.',
      );
      return null;
    }
    const cached = cache.get(entry);
    if (cached) return cached;
    const depthError = () =>
      context.issue(
        entry.path,
        style.span,
        'asset.style-depth',
        'Style inheritance allows at most three levels.',
      );
    if (active.size >= 3) {
      depthError();
      return null;
    }
    active.add(entry);
    const state = states.get(entry.symbol.modulePath)!;
    const target = style.parent && context.resolve(state, style.parent, 'style');
    const parent = target ? visit(target) : null;
    active.delete(entry);
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > 3) depthError();
    const body = bindBodyReferences(context, state, style);
    indexStyleSources(sources, entry.path, body.statements);
    const statements = parent
      ? mergeStyleBody(parent, body, (c) => context.chargeTree(entry.path, style.span, c))
      : body.statements;
    const resolved =
      parent?.statements === statements ? { ...parent, depth } : buildStyleBody(statements, depth);
    cache.set(entry, resolved);
    return resolved;
  };
  for (const { entry } of styles) visit(entry);
  return {
    stylePath: sources.get.bind(sources),
    resolve: (state, chart) => {
      const body = bindBodyReferences(context, state, chart);
      const entry = chart.parent && context.resolve(state, chart.parent, 'style');
      const base = entry ? cache.get(entry) : undefined;
      const charge = (count: number) => context.chargeTree(state.path, chart.span, count);
      const statements = base ? mergeStyleBody(base, body, charge) : body.statements;
      if (base && statements === base.statements) charge(base.weight);
      if (base && chart.layout === 'flat' && statements.some((s) => s.kind === 'face'))
        context.issue(
          state.path,
          chart.span,
          'asset.invalid-scope',
          'Flat charts cannot inherit face scopes.',
        );
      return { kind: 'chart', id: chart.id, span: chart.span, layout: chart.layout, statements };
    },
  };
};

export const buildSurfaceContract = (
  s: LowerScope,
  entry: AssemblyEntry,
  decl: AssetSurfaceContractDecl,
): TypedSurfaceContract | null => {
  if (decl.material === null)
    s.issue(decl.span, 'asset.missing-material', 'Surface contracts require an explicit material.');
  const readDim = (expr: ProgramExpr): AssetTexelValue | null => {
    const value = s.eval(expr, 'texel');
    const n = exactInt(value, 'texel');
    return n !== null && n > 0n
      ? (value as AssetTexelValue)
      : s.fail(
          expr.span,
          'asset.invalid-size',
          'Atlas and chart dimensions require positive integral texel values.',
        );
  };
  const charts = collectRecord(
    s,
    decl.charts,
    'asset.duplicate-chart',
    'Surface chart',
    (chart) => {
      let width: AssetTexelValue | null = null;
      let height: AssetTexelValue | null = null;
      if (chart.size !== null) {
        if (chart.size.kind !== 'vector' || chart.size.values.length !== 2)
          return s.fail(
            chart.span,
            'asset.invalid-size',
            'Chart size requires (width, height) in pixels.',
          );
        [width, height] = [readDim(chart.size.values[0]!), readDim(chart.size.values[1]!)];
        if (!width || !height) return null;
      }
      return {
        id: chart.id,
        layout: chart.layout,
        width,
        height,
        coverage: chart.coverage,
        span: chart.span,
      };
    },
  );
  return decl.material === null
    ? null
    : { symbol: entry.symbol, charts, material: decl.material, span: decl.span };
};

const readStaticTexelInt = (expr: ProgramExpr): bigint | null => {
  if (expr.kind === 'unary') {
    const val = readStaticTexelInt(expr.operand);
    return val === null ? null : expr.operator === '-' ? -val : val;
  }
  if (expr.kind !== 'number' || expr.unit !== 'texel' || expr.denominator === 0n) return null;
  const [n, d] =
    expr.denominator < 0n
      ? [-expr.numerator, -expr.denominator]
      : [expr.numerator, expr.denominator];
  return n % d === 0n ? n / d : null;
};

const readChartOrigin = (
  stmt: ProgramTextureChart,
  issue: (span: SourceSpan, code: string, message: string) => void,
) => {
  const atProp = stmt.statements.find(
    (e): e is ProgramProperty => e.kind === 'property' && e.name === 'at',
  );
  const originSpan = atProp?.span ?? stmt.span;
  if (!atProp) return { origin: null as readonly [bigint, bigint] | null, originSpan };
  let origin: readonly [bigint, bigint] | null = null;
  if (atProp.value.kind === 'vector' && atProp.value.values.length === 2) {
    const [x, y] = [
      readStaticTexelInt(atProp.value.values[0]!),
      readStaticTexelInt(atProp.value.values[1]!),
    ];
    if (x !== null && y !== null) origin = [x, y];
  }
  if (!origin)
    issue(
      originSpan,
      'asset.invalid-chart-origin',
      'Surface chart origins require exactly two integral texel coordinates.',
    );
  return { origin, originSpan };
};

const validateConcreteSurfaceCharts = (
  source: AssetUnloweredTextureSource | null,
  def: TypedSurfaceContract,
  ownerSpan: SourceSpan,
  issue: (span: SourceSpan, code: string, message: string) => void,
): void => {
  const texture = source?.payload ?? null;
  if (!texture)
    issue(
      ownerSpan,
      'asset.missing-surface-texture',
      'A concrete surface must directly own an explicit texture payload.',
    );
  const charts = new Map<
    string,
    {
      layout: ProgramTextureChart['layout'];
      maskSpan: SourceSpan | null;
      origin: readonly [bigint, bigint] | null;
      originSpan: SourceSpan;
      span: SourceSpan;
    }
  >();
  for (const stmt of texture?.statements ?? []) {
    if (stmt.kind !== 'chart') continue;
    if (charts.has(stmt.id))
      issue(stmt.span, 'asset.duplicate-chart', dupMsg('Surface texture chart')(stmt.id));
    charts.set(stmt.id, {
      layout: stmt.layout,
      maskSpan: stmt.statements.find((c) => c.kind === 'mask')?.span ?? null,
      ...readChartOrigin(stmt, issue),
      span: stmt.span,
    });
  }
  for (const chart of Object.values(def.charts)) {
    const c = charts.get(chart.id);
    if (!c) {
      issue(
        source?.span ?? ownerSpan,
        'asset.missing-chart',
        `Surface texture is missing ABI chart "${chart.id}".`,
      );
      continue;
    }
    if (c.layout !== chart.layout)
      issue(
        c.span,
        'asset.chart-layout-mismatch',
        `Surface chart "${chart.id}" has the wrong layout.`,
      );
    if (c.origin && (c.origin[0] < 0n || c.origin[1] < 0n))
      issue(
        c.originSpan,
        'asset.chart-out-of-bounds',
        `Surface chart "${chart.id}" lies outside its texture atlas.`,
      );
    if (chart.coverage === 'binary' && !c.maskSpan)
      issue(
        c.span,
        'asset.missing-coverage',
        `Binary chart "${chart.id}" requires an explicit mask.`,
      );
    if (c.maskSpan && c.layout !== 'flat')
      issue(c.maskSpan, 'asset.chart-coverage-mismatch', 'Only flat charts can use masks.');
    if (chart.coverage === 'opaque' && c.maskSpan)
      issue(
        c.maskSpan,
        'asset.chart-coverage-mismatch',
        `Opaque chart "${chart.id}" cannot declare transparent coverage.`,
      );
  }
  for (const [id, c] of charts)
    if (!def.charts[id])
      issue(
        c.span,
        'asset.unknown-chart',
        `Surface texture declares chart "${id}" outside its ABI.`,
      );
  if (texture && texture.statements.length === 0)
    issue(texture.span, 'asset.missing-chart', 'Surface texture must contain its ABI charts.');
};

export const buildSurface = (
  s: LowerScope,
  entry: AssemblyEntry,
  resolveChart: ChartResolver,
): TypedSurface | null => {
  const decl = entry.declaration as AssetSurfaceDecl;
  const contractEntry =
    decl.contract === null ? entry : s.resolve(decl.contract, 'surface-contract');
  if (!contractEntry) return null;
  let textureSource: AssetUnloweredTextureSource | null = null;
  if (decl.texture !== null) {
    const statements = decl.texture.statements.map((item) => {
      if (item.kind === 'chart') return resolveChart.resolve(s.state, item);
      if (item.kind !== 'stamp-decl' || item.source.kind === 'inline')
        return bindGrainStatement(s.context, s.state, item);
      const { target, args } = item.source;
      const tpl = s.resolve(target, 'stamp')?.declaration;
      if (tpl?.kind !== 'stamp') return item;
      if (args.length !== tpl.parameters.length) {
        s.issue(
          item.span,
          'asset.stamp-arity',
          `Expected ${tpl.parameters.length} stamp color arguments.`,
        );
        return item;
      }
      const roles = new Map(tpl.parameters.map((key, i) => [key, args[i]!]));
      const layers = tpl.body.layers.map((l) => ({
        ...l,
        fill: roles.get(l.fill.value) ?? { ...l.fill, span: target.span },
      }));
      return { ...item, source: { ...tpl.body, layers } };
    });
    textureSource = {
      kind: 'unlowered-texture-source',
      stylePath: resolveChart.stylePath,
      payload: { ...decl.texture, statements },
      span: decl.texture.span,
    };
  }
  const contract =
    decl.contract === null
      ? buildSurfaceContract(s, entry, {
          ...decl,
          kind: 'surface-contract',
          charts: (textureSource?.payload.statements ?? [])
            .filter((st) => st.kind === 'chart')
            .map((ch) => ({
              kind: 'chart-abi',
              id: ch.id,
              layout: ch.layout,
              size: null,
              coverage: ch.statements.some((st) => st.kind === 'mask') ? 'binary' : 'opaque',
              span: ch.span,
            })),
        })
      : s.tables.surfaceContracts[contractEntry.symbol.key];
  if (!contract) return null;
  if (decl.contract === null) s.tables.surfaceContracts[entry.symbol.key] = contract;
  if (decl.material === null || decl.material !== contract.material)
    s.issue(
      decl.span,
      'asset.material-mismatch',
      'A concrete surface must explicitly use its contract material.',
    );
  const styleIssue = withStyleSources(textureSource, s.context.issue);
  validateConcreteSurfaceCharts(textureSource, contract, decl.span, (span, code, msg) =>
    styleIssue(s.path, span, code, msg),
  );
  return {
    symbol: entry.symbol,
    contract: contract.symbol,
    textureSource,
    material: decl.material ?? contract.material,
    ...(decl.materialProperties !== undefined
      ? { materialProperties: decl.materialProperties }
      : {}),
    span: decl.span,
  };
};

// ── Components & geometry compilation ────────────────────────────────────────────────────────

interface GeometryCompileContext {
  readonly s: LowerScope;
  readonly environment: AssetExpressionTypeEnvironment;
  readonly surfaceChart: (port: string, chart: string) => boolean;
  readonly badBind: (span: SourceSpan, msg: string) => void;
}

const FACE_DIRECTIONS = new Set(['north', 'south', 'east', 'west', 'up', 'down']);
const CHILD_RULES: Readonly<Record<string, readonly [ReadonlySet<string>, string]>> = {
  bone: [
    new Set(['bone', 'cube', 'plane', 'taper', 'wedge', 'cylinder', 'locator']),
    'Bones may contain only bone, cube, plane, taper, wedge, cylinder, or locator children.',
  ],
  cube: [new Set(['face']), 'Cubes may contain only direct face children.'],
};
const EMPTY_CHILD_RULE: readonly [ReadonlySet<string>, string] = [
  new Set<string>(),
  'Plane, locator, and face nodes cannot contain geometry children.',
];
const COMPETING_BONE_PROPS = new Set([
  'parent',
  'at',
  'offset',
  'rotate',
  'pivot',
  'visible',
  'scale',
]);
const PORT_KIND: Readonly<Record<TypedPort['domain'], AssetSymbolKind | undefined>> = {
  surface: undefined,
  rig: 'rig-contract',
  socket: 'socket-contract',
};

const compileGeomProperty = (
  stmt: AssetGeometryBlock,
  prop: AssetGeometryProperty,
  ctx: GeometryCompileContext,
  typed: TypedGeometryStatement[],
): void => {
  const { fields, role, option } = geometryKinds[stmt.keyword];
  if (prop.name === 'mirror_x') {
    if (role !== 'primitive')
      ctx.s.issue(
        prop.span,
        'asset.invalid-geometry-property',
        'Property "mirror_x" is allowed only on geometric surface primitives.',
      );
    else if (prop.value.kind !== 'name' || !prop.value.value || prop.value.value === stmt.id)
      ctx.s.issue(
        prop.value.span,
        'asset.invalid-mirror-target',
        'mirror_x must name a distinct sibling geometry node identifier.',
      );
    else typed.push({ kind: 'typed-geometry-mirror', targetId: prop.value.value, span: prop.span });
    return;
  }
  if (option?.name === prop.name) {
    if (prop.value.kind !== 'name' || !option.allowed.includes(prop.value.value))
      ctx.s.issue(
        prop.value.span,
        'asset.invalid-geometry-property',
        `Property "${prop.name}" must be one of ${option.allowed.join(', ')}.`,
        docsHint('model'),
        prop.value.kind === 'name' ? choices(prop.value.value, option.allowed) : undefined,
      );
    else
      typed.push({
        kind: 'typed-geometry-option',
        name: option.name,
        value: prop.value.value,
        span: prop.span,
      });
    return;
  }
  const expected = Object.hasOwn(fields, prop.name) ? fields[prop.name] : undefined;
  if (expected === undefined) {
    const allowed = [
      ...Object.keys(fields),
      ...(role === 'primitive' ? ['mirror_x'] : []),
      ...(option ? [option.name] : []),
    ];
    ctx.s.issue(
      prop.span,
      'asset.invalid-geometry-property',
      `Property "${prop.name}" is not allowed on a ${stmt.keyword}.`,
      docsHint('model'),
      choices(prop.name, allowed),
    );
    return;
  }
  const res = checkAssetExpression(prop.value, ctx.environment, expected);
  if (res.ok)
    typed.push({
      kind: 'typed-geometry-property',
      name: prop.name,
      type: expected,
      expression: prop.value,
      span: prop.span,
    });
  else reportValueDiags(res.diagnostics, ctx.s.path, ctx.s.context.issue);
};

const compileGeomBlock = (
  statement: AssetGeometryBlock,
  ctx: GeometryCompileContext,
): TypedGeometryBlock => {
  const typed: TypedGeometryStatement[] = [];
  const surfaces: AssetGeometrySurfaceBind[] = [];
  const children: AssetGeometryBlock[] = [];
  const names = new Set<string>();
  for (const child of statement.statements) {
    if (child.kind === 'geometry-surface-bind') surfaces.push(child);
    else if (child.kind === 'geometry-block') children.push(child);
    else {
      ctx.s.uniqueDup(
        names,
        child.name,
        child.span,
        'asset.duplicate-geometry-property',
        'Geometry property',
      );
      compileGeomProperty(statement, child, ctx, typed);
    }
  }
  const spec = geometryKinds[statement.keyword];
  for (const req of spec.required)
    if (!names.has(req))
      ctx.s.issue(
        statement.span,
        'asset.missing-geometry-property',
        `A ${statement.keyword} requires an explicit "${req}" property.`,
      );
  const owner = spec.role === 'primitive';
  if (surfaces.length > 0 && !owner)
    ctx.badBind(surfaces[0]!.span, `${statement.keyword} cannot own a surface chart binding.`);
  if (owner && surfaces.length !== 1)
    ctx.badBind(
      statement.span,
      `${statement.keyword} requires exactly one typed surface chart binding.`,
    );
  for (const sf of surfaces) {
    if (!ctx.surfaceChart(sf.surfacePort, sf.chart))
      ctx.badBind(
        sf.span,
        'Geometry chart binding must name a chart in a required surface contract.',
      );
    typed.push({
      kind: 'typed-geometry-surface-bind',
      surfacePort: sf.surfacePort,
      chart: sf.chart,
      span: sf.span,
    });
  }
  const [allowed, msg] = CHILD_RULES[statement.keyword] ?? EMPTY_CHILD_RULE;
  const faceNames = new Set<string>();
  for (const child of children) {
    if (!allowed.has(child.keyword)) {
      ctx.s.issue(child.span, 'asset.invalid-geometry-scope', msg);
      continue;
    }
    if (statement.keyword === 'cube') {
      if (!FACE_DIRECTIONS.has(child.id))
        ctx.s.issue(
          child.span,
          'asset.invalid-geometry-face',
          'Cube faces must use a canonical face direction.',
        );
      ctx.s.unique(
        faceNames,
        child.id,
        child.span,
        'asset.duplicate-geometry-face',
        'Cube face directions must be unique.',
      );
    }
    typed.push(compileGeomBlock(child, ctx));
  }
  return {
    kind: 'typed-geometry-block',
    collision: statement.collision,
    ...(statement.patches ? { patches: statement.patches } : {}),
    keyword: statement.keyword,
    id: statement.id,
    statements: typed,
    span: statement.span,
  };
};

const walkGeometryHierarchy = (
  s: LowerScope,
  nodes: readonly TypedGeometryStatement[],
  isRoot: boolean,
  bones: Set<string>,
  boundBones: ReadonlySet<string>,
  anchorBone: string | null,
): void => {
  for (const stmt of nodes) {
    s.context.chargeTree(s.path, stmt.span, 1);
    if (stmt.kind !== 'typed-geometry-block') continue;
    const isBound = stmt.keyword === 'bone' && (boundBones.has(stmt.id) || anchorBone === stmt.id);
    if (isRoot && !isBound)
      s.issue(
        stmt.span,
        'asset.unanchored-geometry',
        'Every geometry root must descend from its placement authority.',
      );
    if (stmt.keyword === 'bone')
      s.uniqueDup(bones, stmt.id, stmt.span, 'asset.duplicate-geometry-bone', 'Geometry bone');
    if (isBound)
      for (const child of stmt.statements)
        if (child.kind === 'typed-geometry-property' && COMPETING_BONE_PROPS.has(child.name))
          s.issue(
            child.span,
            'asset.bound-bone-transform',
            'A geometry bone bound to a semantic joint cannot author a competing transform property.',
          );
    walkGeometryHierarchy(s, stmt.statements, false, bones, boundBones, anchorBone);
  }
};

const buildSocketBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
): readonly TypedSocketBinding[] => {
  const socketBindings: TypedSocketBinding[] = [];
  const endpoints = new Set<string>();
  for (const b of decl.socketBindings) {
    const port = portsById.get(b.port);
    const contract =
      port?.domain === 'socket' ? s.tables.socketContracts[port.type.key] : undefined;
    if (port?.domain !== 'socket' || !contract) {
      s.issue(
        b.span,
        'asset.invalid-socket-binding',
        'A component socket binding must name one declared socket port.',
      );
      continue;
    }
    s.uniqueDup(
      endpoints,
      b.port,
      b.span,
      'asset.duplicate-socket-binding',
      'Socket port',
      'bound',
    );
    const frame = s.frame(b.frame, contract.handedness, b.span);
    if (frame)
      socketBindings.push({ port: b.port, geometryBone: b.geometryBone, frame, span: b.span });
  }
  for (const port of ports)
    if (port.domain === 'socket' && !endpoints.has(port.id))
      s.issue(
        decl.span,
        'asset.missing-socket-endpoint',
        `Socket port "${port.id}" requires exactly one geometry endpoint.`,
      );
  return socketBindings;
};

const buildComponentBindings = (
  s: LowerScope,
  decl: AssetComponentDecl,
  ports: readonly TypedPort[],
  portsById: ReadonlyMap<string, TypedPort>,
) => {
  const reqRig = ports.filter((p) => p.domain === 'rig' && p.direction === 'requires');
  const reqSocket = ports.filter((p) => p.domain === 'socket' && p.direction === 'requires');
  const rigBound = reqRig.length === 1 && reqSocket.length === 0;
  const socketAnchored = reqRig.length === 0 && reqSocket.length === 1;
  const badPlace = (span: SourceSpan, msg: string) =>
    s.issue(span, 'asset.component-placement', msg);
  if (!rigBound && !socketAnchored)
    badPlace(
      decl.span,
      'A component must be either one-rig-bound or one-required-socket-anchored.',
    );
  const jointBindings: TypedJointBinding[] = [];
  const boundBones = new Set<string>();
  const boundJoints = new Set<string>();
  const rig = reqRig.length === 1 ? s.tables.rigs[reqRig[0]!.type.key] : undefined;
  for (const b of decl.jointBindings) {
    if (!rigBound || !rig) {
      badPlace(b.span, 'Only a rig-bound component may bind semantic joints.');
      continue;
    }
    const [port, joint, extra] = b.rigJoint.segments;
    if (extra !== undefined || port !== reqRig[0]?.id || !joint || !rig.joints[joint]) {
      s.issue(
        b.span,
        'asset.invalid-joint-binding',
        'A component joint binding must name its required rig port and a declared semantic joint.',
      );
      continue;
    }
    if (boundBones.has(b.geometryBone) || boundJoints.has(joint))
      s.issue(
        b.span,
        'asset.duplicate-joint-binding',
        'Geometry bones and semantic joints bind at most once per component.',
      );
    boundBones.add(b.geometryBone);
    boundJoints.add(joint);
    jointBindings.push({ geometryBone: b.geometryBone, rigJoint: joint, span: b.span });
  }
  if (rigBound && jointBindings.length === 0)
    badPlace(decl.span, 'A rig-bound component requires at least one semantic joint binding.');
  const socketBindings = buildSocketBindings(s, decl, ports, portsById);
  const anchorBone = socketAnchored
    ? (socketBindings.find((b) => b.port === reqSocket[0]?.id)?.geometryBone ?? null)
    : null;
  const authMsg = rigBound
    ? 'Rig-bound socket endpoints must attach to semantic joint-bound geometry bones.'
    : 'Socket-anchored endpoints must share the required socket anchor geometry bone.';
  for (const b of socketBindings)
    if (!(rigBound ? boundBones.has(b.geometryBone) : b.geometryBone === anchorBone))
      s.issue(b.span, 'asset.socket-placement-authority', authMsg);
  return { jointBindings, socketBindings, boundBones, anchorBone };
};

export const buildComponent = (s: LowerScope, entry: AssemblyEntry): TypedComponent => {
  const decl = entry.declaration as AssetComponentDecl;
  const parameters = nullRecord<AssetValueType>();
  const parameterDefaults = nullRecord<AssetValue>();
  for (const p of decl.parameters) {
    if (parameters[p.id] !== undefined)
      s.dup(p.span, 'asset.duplicate-parameter', 'Component parameter', p.id);
    parameters[p.id] = p.type;
    const val = p.defaultValue ? s.eval(p.defaultValue, p.type) : null;
    if (val !== null) parameterDefaults[p.id] = val;
  }
  const ports: TypedPort[] = [];
  const portsById = new Map<string, TypedPort>();
  for (const port of decl.ports) {
    if (portsById.has(port.id)) s.dup(port.span, 'asset.duplicate-port', 'Component port', port.id);
    const target = s.resolve(port.type, PORT_KIND[port.domain]);
    if (!target) continue;
    if (
      port.domain === 'surface' &&
      target.declaration.kind !== 'surface-contract' &&
      !(target.declaration.kind === 'surface' && target.declaration.contract === null)
    ) {
      s.issue(
        port.span,
        'asset.symbol-kind',
        'Expected a shared contract or a surface with an inferred contract.',
      );
      continue;
    }
    const typed: TypedPort = {
      direction: port.direction,
      domain: port.domain,
      id: port.id,
      type: target.symbol,
      capacity: port.capacity,
      span: port.span,
    };
    ports.push(typed);
    portsById.set(port.id, typed);
  }
  const { jointBindings, socketBindings, boundBones, anchorBone } = buildComponentBindings(
    s,
    decl,
    ports,
    portsById,
  );
  const geomCtx: GeometryCompileContext = {
    s,
    environment: new Map(Object.entries(parameters)),
    surfaceChart: (portId, chart) => {
      const port = portsById.get(portId);
      const c = port?.domain === 'surface' ? s.tables.surfaceContracts[port.type.key] : undefined;
      return port?.direction === 'requires' && c?.charts[chart] !== undefined;
    },
    badBind: (span, msg) => s.issue(span, 'asset.surface-chart-binding', msg),
  };
  const statements: TypedGeometryStatement[] = [];
  for (const stmt of decl.geometry.statements) {
    if (stmt.kind === 'geometry-block') statements.push(compileGeomBlock(stmt, geomCtx));
    else
      s.issue(
        stmt.span,
        stmt.kind === 'geometry-surface-bind'
          ? 'asset.surface-chart-binding'
          : 'asset.invalid-geometry-property',
        stmt.kind === 'geometry-surface-bind'
          ? 'A geometry surface binding must belong to a surface primitive.'
          : 'Component geometry cannot contain root-level properties.',
      );
  }
  const geometry: TypedGeometryPayload = {
    kind: 'typed-geometry',
    statements,
    span: decl.geometry.span,
  };
  const geometryBones = new Set<string>();
  walkGeometryHierarchy(s, geometry.statements, true, geometryBones, boundBones, anchorBone);
  for (const [list, label] of [
    [jointBindings, 'Joint binding'],
    [socketBindings, 'Socket endpoint'],
  ] as const)
    for (const b of list)
      if (!geometryBones.has(b.geometryBone))
        s.issue(
          b.span,
          'asset.missing-geometry-bone',
          `${label} names missing geometry bone "${b.geometryBone}".`,
        );
  return {
    symbol: entry.symbol,
    parameters,
    parameterDefaults,
    ports,
    jointBindings,
    socketBindings,
    geometry,
    span: decl.span,
  };
};
