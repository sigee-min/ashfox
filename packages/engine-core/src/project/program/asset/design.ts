import { declFailure } from '@ashfox/internal-contracts';
import { schemas, choice } from '../syntax/modelReader';
import { parseNamedBlock } from '../syntax/blockParser';
import { BlockAbort, type BlockParserState } from '../syntax/blockCursor';
import { extractExportedDesignData, hasDesignChecks } from '../syntax/designExtract';
import { freeze } from '../../../immutable';
import type {
  AssetDesignCheck,
  AssetDesignDecl,
  AssetDesignField,
  AssetValueType,
} from './contract';
import { isSnakeCase, join, type AssetReader } from './parserSupport';
import { snakeDetails, docsHint } from '../../source/suggest';
import { toSnakeCaseTrap } from '@ashfox/internal-contracts';

export const parseAssetValueType = (reader: AssetReader): AssetValueType => {
  const first = reader.id('Expected a closed value type.');
  let value = first.value;
  if (reader.match('<')) {
    const inner = reader.id('Expected a type argument.');
    reader.expect('>', 'Expected > after a type argument.');
    value += '<' + inner.value + '>';
  }
  const normalized = value === 'number' ? 'ratio' : value;
  return choice(reader, schemas.valueType, 'type', { value: normalized, span: first.span });
};

export const readAssetDesignDecl = (
  reader: AssetReader,
  exported: boolean,
  count: () => void,
  matchWord: (word: string) => boolean,
): AssetDesignDecl => {
  const start = reader.take();
  const id = reader.id('Expected a design name.');
  const fields: AssetDesignField[] = [];
  const checks: AssetDesignCheck[] = [];
  reader.block(() => {
    count();
    const check = matchWord('check');
    const name = reader.id('Expected a design field or check name.');
    if (!isSnakeCase(name.value)) {
      const snake = toSnakeCaseTrap(name.value);
      reader.fail(
        'asset.invalid-key',
        `Design field "${name.value}" must be snake_case.`,
        name,
        docsHint('model'),
        snakeDetails(name.value, snake),
      );
    }
    if (!check) reader.expect(':', 'Design fields require an explicit closed type.');
    const type = check ? 'bool' : reader.valueType();
    reader.expect('=', 'Design fields and checks require an expression.');
    const value = reader.expression();
    reader.finish();
    const span = join(name.span, value.span);
    if (check) checks.push(freeze({ id: name.value, value, span }));
    else fields.push(freeze({ id: name.value, type, value, span }));
  });
  return freeze({
    kind: 'design',
    typedDesign: null,
    exported,
    id: id.value,
    fields: freeze(fields),
    checks: freeze(checks),
    span: join(start.span, reader.blockEnd()),
  });
};

export const readSchemaDesign = (
  state: BlockParserState,
  exported: boolean,
  count: () => void,
): AssetDesignDecl => {
  const declaration = parseNamedBlock(state);
  declaration.block.statements.forEach(count);
  const { span, name, typedDesign } = declaration;
  if (typedDesign && hasDesignChecks(declaration)) {
    extractExportedDesignData(
      [{ kind: 'export', declaration, span }],
      (design, check, checkSpan) => {
        state.diagnostics.push({
          ...declFailure(
            'asset.design-check',
            `Design check "${design}.${check}" failed.`,
            checkSpan,
          ),
          path: state.path,
        });
        throw new BlockAbort();
      },
      undefined,
      { unitKey: state.path },
    );
  }
  return freeze({
    kind: 'design',
    exported,
    id: name ?? '',
    typedDesign,
    fields: freeze([]),
    checks: freeze([]),
    span,
  });
};
