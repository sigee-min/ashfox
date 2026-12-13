import { declFailure } from '@ashfox/internal-contracts';
import { readDeclaration } from '@ashfox/internal-contracts';
import type { AshfoxBlock, AshfoxMapEntry, AshfoxStatement } from './blockAst';
import type { BlockParserState } from './blockCursor';
import { extractDesignCheck } from './designExtract';
import { declarationSchemas, type TypedDesign } from './schemas';

const reportInvalidDesignStatement = (state: BlockParserState, stmt: AshfoxStatement): void => {
  const check = stmt.kind === 'bare' && stmt.stmtKind === 'check';
  state.diagnostics.push({
    ...declFailure(
      check ? 'design.invalid-check' : 'design.invalid-field',
      check ? 'Expected "check name = expression;".' : 'Expected a schema field assignment.',
      stmt.span,
      { expected: { type: check ? 'check' : 'assignment' }, actual: stmt.kind },
    ),
    path: state.path,
  });
};

const collectDesignEntries = (state: BlockParserState, block: AshfoxBlock): AshfoxMapEntry[] => {
  const entries: AshfoxMapEntry[] = [];
  for (const stmt of block.statements) {
    if (stmt.kind === 'assign' && !stmt.easing)
      entries.push({ key: stmt.path, value: stmt.value, span: stmt.span });
    else if (!extractDesignCheck(stmt)) reportInvalidDesignStatement(state, stmt);
  }
  return entries;
};

export const readTypedDesign = (
  state: BlockParserState,
  schema: string,
  block: AshfoxBlock,
): TypedDesign | null => {
  const entries = collectDesignEntries(state, block);
  const result = readDeclaration(
    schema,
    { entries, span: block.span },
    { schemas: declarationSchemas.design, imports: state.imports },
  );
  for (const diagnostic of result.diagnostics)
    state.diagnostics.push({ ...diagnostic, path: state.path });
  return result.value ? (Object.freeze({ schema, value: result.value }) as TypedDesign) : null;
};
