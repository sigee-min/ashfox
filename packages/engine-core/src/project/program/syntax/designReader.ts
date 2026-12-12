import { readDeclaration } from '@ashfox/internal-contracts';
import type { AshfoxBlock, AshfoxMapEntry } from './blockAst';
import type { BlockParserState } from './blockCursor';
import { extractDesignCheck } from './designExtract';
import { LANGUAGE_SCHEMAS, type TypedDesign } from './schemas';

export const readTypedDesign = (
  state: BlockParserState,
  schema: string,
  block: AshfoxBlock,
): TypedDesign | null => {
  const entries: AshfoxMapEntry[] = [];
  for (const stmt of block.statements) {
    if (stmt.kind === 'assign' && !stmt.easing)
      entries.push({ key: stmt.path, value: stmt.value, span: stmt.span });
    else if (!extractDesignCheck(stmt)) {
      const check = stmt.kind === 'bare' && stmt.stmtKind === 'check';
      state.diagnostics.push({
        code: check ? 'design.invalid-check' : 'design.invalid-field',
        severity: 'error',
        path: state.path,
        span: stmt.span,
        message: check
          ? 'Expected "check name = expression;".'
          : 'Expected a schema field assignment.',
        expected: { type: check ? 'check' : 'assignment' },
        actual: stmt.kind,
      });
    }
  }
  const result = readDeclaration(
    schema,
    { entries, span: block.span },
    { schemas: LANGUAGE_SCHEMAS, imports: state.imports },
  );
  for (const diagnostic of result.diagnostics)
    state.diagnostics.push({ ...diagnostic, path: state.path });
  return result.value ? (Object.freeze({ schema, value: result.value }) as TypedDesign) : null;
};
