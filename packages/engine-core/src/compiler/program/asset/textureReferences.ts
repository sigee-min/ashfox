import {
  NEUTRAL_GRAIN,
  type ChartBody,
  type GrainRecipe,
  type ProgramChartStatement,
  type ProgramTextureStatement,
  type ProgramExpr,
} from '../../../project/program/syntax/contract';
import type { AssemblyContext, BuildState } from './hir/scope';

/** Resolves a grain resource name in the scope that wrote it; `none` is the neutral surface. */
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
  const segments = value.value.split('.');
  const name = { kind: 'qualified-name' as const, segments, span: value.span };
  const declaration = context.resolve(state, name, 'grain')?.declaration;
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
  const recipe = resolveGrain(context, state, value);
  return { kind: 'grain', value, recipe, seed: null, span };
};

/** Gives a texture's own grain statement its recipe; other statements pass through. */
export const bindGrainStatement = (
  context: AssemblyContext,
  state: BuildState,
  statement: ProgramTextureStatement,
): ProgramTextureStatement =>
  statement.kind === 'grain'
    ? { ...statement, recipe: resolveGrain(context, state, statement.value) }
    : statement;

/** Binds the mask and grain resources a chart or style names, in that body's own module. */
export const bindBodyReferences = (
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
    if (declaration?.kind !== 'mask') return statement;
    return { ...statement, source: { kind: 'inline', shapes: declaration.shapes } };
  });
  return statements.some((s, i) => s !== body.statements[i]) ? { ...body, statements } : body;
};
