import type {
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
} from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import type { AssetUnloweredTextureSource } from './contract';
import type { AssetTextureIssue } from './texture/contract';

// Index only authored style nodes, once before inheritance. Inline paint
// rewrites preserve span identity even when they replace the expression.
export const indexStyleSources = (
  sources: WeakMap<SourceSpan, string>,
  path: string,
  statements: readonly ProgramChartStatement[],
): void => {
  const expression = (value: ProgramExpr): void => {
    sources.set(value.span, path);
    switch (value.kind) {
      case 'binary':
        expression(value.left);
        expression(value.right);
        break;
      case 'unary':
        expression(value.operand);
        break;
      case 'member':
        expression(value.object);
        break;
      case 'vector':
        value.values.forEach(expression);
        break;
      case 'call':
        value.args.forEach(expression);
    }
  };
  const property = (item: ProgramProperty) => {
    sources.set(item.span, path);
    expression(item.value);
  };
  for (const item of statements) {
    if (item.kind === 'property') property(item);
    else {
      sources.set(item.span, path);
      if (item.kind === 'face') indexStyleSources(sources, path, item.statements);
      if (item.kind === 'pattern' || item.kind === 'stamp') item.properties.forEach(property);
    }
  }
};

export const withStyleSources =
  (source: AssetUnloweredTextureSource | null, issue: AssetTextureIssue): AssetTextureIssue =>
  (path, span, ...details) =>
    issue(source?.stylePath(span) ?? path, span, ...details);
