import { readEmissionDesign } from './emissionReader';
import { readLookFields } from './lookFields';
import { declFailure, readDeclaration } from '@ashfox/internal-contracts';
import type { AshfoxNamedBlock, AshfoxBlock, AshfoxMapEntry, AshfoxStatement } from './blockAst';
import type { BlockParserState } from './blockCursor';
import { extractDesignCheck } from './designExtract';
import { declarationSchemas, type AssetTraits, type TypedDesign } from './schemas';

type ReaderState = Pick<BlockParserState, 'imports' | 'path' | 'diagnostics'>;
const reportInvalidDesignStatement = (state: ReaderState, stmt: AshfoxStatement): void => {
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

const collectDesignEntries = (
  state: ReaderState,
  block: AshfoxBlock,
  checks: boolean,
): AshfoxMapEntry[] => {
  const entries: AshfoxMapEntry[] = [];
  for (const stmt of block.statements) {
    if (stmt.kind === 'assign' && !stmt.easing)
      entries.push({ key: stmt.path, value: stmt.value, span: stmt.span });
    else if (!checks || !extractDesignCheck(stmt)) reportInvalidDesignStatement(state, stmt);
  }
  return entries;
};

export const readTypedDesign = (
  state: ReaderState,
  type: { readonly value: string; readonly span: AshfoxBlock['span'] },
  block: AshfoxBlock,
  name: string | null,
): TypedDesign | null => {
  const schema = type.value;
  const span = Object.hasOwn(declarationSchemas.design, schema) ? block.span : type.span;
  const entries = collectDesignEntries(state, block, name !== null);
  const result =
    schema === 'look_preset'
      ? readLookFields(name ?? schema, entries, span)
      : schema === 'block' || schema === 'surface'
        ? readEmissionDesign(schema, entries, span, declarationSchemas.design, state.imports)
        : readDeclaration(
            schema,
            { entries, span },
            { schemas: declarationSchemas.design, imports: state.imports },
          );
  for (const diagnostic of result.diagnostics)
    state.diagnostics.push({ ...diagnostic, path: state.path });
  return result.value ? (Object.freeze({ schema, value: result.value }) as TypedDesign) : null;
};

export const readAssetTraits = (
  stmt: AshfoxNamedBlock,
  path: string,
  fail: (message: string, span: AshfoxBlock['span']) => never,
): AssetTraits => {
  if (stmt.name || stmt.typeRef) return fail('Expected an unnamed traits block.', stmt.span);
  const state: ReaderState = { imports: new Set(), path, diagnostics: [] };
  const result = readTypedDesign(
    state,
    { value: declarationSchemas.design.asset_traits.id, span: stmt.block.span },
    stmt.block,
    null,
  );
  const error = state.diagnostics[0];
  if (error) return fail(error.message, error.span);
  if (result?.schema !== 'asset_traits') return fail('Invalid traits.', stmt.span);
  return result.value;
};
