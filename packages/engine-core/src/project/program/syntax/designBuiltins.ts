import { NUMERIC_DESIGN_BUILTINS } from '@ashfox/internal-contracts';
import type { AshfoxExpr } from './blockAst';
import { decodeUnitNumber } from './blockLowering';

export { NUMERIC_DESIGN_BUILTINS };

const lowerDesignNumber = (
  expr: Extract<AshfoxExpr, { readonly kind: 'number' }>,
  sign = 1,
): number | undefined => {
  const decoded = decodeUnitNumber(expr, 'any');
  return decoded.ok ? decoded.value * sign : undefined;
};

const lowerDesignMap = (
  entries: readonly { readonly key: string; readonly value: AshfoxExpr }[],
  depth: number,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const entry of entries) {
    const val = lowerDesignValue(entry.value, depth + 1);
    if (val !== undefined) out[entry.key] = val;
  }
  return out;
};

/** Lowers an exported `design` AST value without imposing domain-specific unit errors. */
export const lowerDesignValue = (expr: AshfoxExpr, depth = 0): unknown => {
  if (depth > 16) return undefined;
  switch (expr.kind) {
    case 'number':
      return lowerDesignNumber(expr);
    case 'unary':
      return expr.operand.kind === 'number'
        ? lowerDesignNumber(expr.operand, expr.operator === '-' ? -1 : 1)
        : undefined;
    case 'string':
    case 'color':
    case 'boolean':
    case 'path':
      return expr.value;
    case 'tuple':
    case 'list': {
      const items = expr.elements.map((elem) => lowerDesignValue(elem, depth + 1));
      return items.some((item) => item === undefined) ? undefined : items;
    }
    case 'map':
      return lowerDesignMap(expr.entries, depth);
    default:
      return undefined;
  }
};
