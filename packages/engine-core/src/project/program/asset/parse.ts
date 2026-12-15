import { declFailure } from '@ashfox/internal-contracts';
import { rootDiagnostics } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { lexProgramSource, recoverUnitDiagnostics, type ProgramToken } from '../syntax/lex';
import { expandStaticForTokens } from '@ashfox/internal-contracts/program';
import { sourceSpan } from '../../source/lexer';
import { ASHFOX_ASSET_GRAMMAR, type AssetSourceParseResult } from './contract';
import { Parser } from './parser';

const ASSET_TOKEN_LIMIT = 12000;

export const parseAssetSource = (source: string, path = 'main.ashfox'): AssetSourceParseResult => {
  const lexical = lexProgramSource(source);
  if (lexical.diagnostics.length > 0)
    return freeze({
      path,
      source,
      grammar: ASHFOX_ASSET_GRAMMAR,
      unit: null,
      diagnostics: freeze(
        recoverUnitDiagnostics(
          lexical,
          ASSET_TOKEN_LIMIT,
          () => parseAssetTokens(lexical.tokens, source, path).diagnostics,
        ).map((entry) =>
          freeze({ ...entry, code: entry.code.replace(/^(?:model|program)\./, 'asset.'), path }),
        ),
      ),
    });
  if (lexical.tokens.length > ASSET_TOKEN_LIMIT)
    return freeze({
      path,
      source,
      grammar: ASHFOX_ASSET_GRAMMAR,
      unit: null,
      diagnostics: freeze([
        freeze({
          ...declFailure(
            'asset.token-limit',
            'Asset source contains too many tokens.',
            sourceSpan(source, 0, source.length),
          ),
          path,
        }),
      ]),
    });
  return parseAssetTokens(lexical.tokens, source, path);
};

const parseAssetTokens = (
  tokens: readonly ProgramToken[],
  source: string,
  path: string,
): AssetSourceParseResult => {
  const expanded = expandStaticForTokens(tokens);
  if (expanded.diagnostics.length > 0) {
    return freeze({
      path,
      source,
      grammar: ASHFOX_ASSET_GRAMMAR,
      unit: null,
      diagnostics: freeze(
        rootDiagnostics(expanded.diagnostics).map((entry) =>
          freeze({ ...entry, code: entry.code.replace(/^(?:model|program)\./, 'asset.'), path }),
        ),
      ),
    });
  }
  return new Parser(expanded.tokens, source, path).result();
};
