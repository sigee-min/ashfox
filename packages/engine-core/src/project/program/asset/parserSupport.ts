import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import { schemas, readFields } from '../syntax/modelReader';
import type { AssetTraits } from '../syntax/schemas';
import type { ProgramExpr } from '../syntax/contract';
import type { ProgramToken } from '../syntax/lex';
import type { SourceSpan } from '../../source/contract';
import { docsHint, snakeDetails } from '../../source/suggest';
import { choices, rootDiagnostics, compareText, toSnakeCaseTrap } from '@ashfox/internal-contracts';
import { parseOutputsTokens, type RawDeclaredOutput } from '../../directory/declarations';
import type { LookBlockSpec } from '../../directory/lookDecl';
import { parsePreviewTokens } from './preview';
import type { RawDeclaredPreview } from '../../directory/previewDecl';
import {
  ASHFOX_ASSET_GRAMMAR,
  type AssetDeclaration,
  type AssetDiagnostic,
  type AssetFrameDecl,
  type AssetImportDecl,
  type AssetPropertyDecl,
  type AssetQualifiedName,
  type AssetSourceParseResult,
  type AssetSourceUnit,
  type AssetValueType,
} from './contract';

export type Token = ProgramToken;
export class ParserAbort extends Error {}

export interface AssetReader {
  readonly source: string;
  readonly current: () => Token;
  readonly end: () => boolean;
  readonly take: () => Token;
  readonly prevSpan: () => SourceSpan;
  readonly nextIsWord: (value: string) => boolean;
  readonly check: (value: string) => boolean;
  readonly match: (value: string) => boolean;
  readonly checkWord: (value: string) => boolean;
  readonly fail: (
    code: string,
    message: string,
    token?: Token,
    hint?: string,
    details?: DiagnosticDetails,
  ) => void;
  readonly failSpan: (
    code: string,
    message: string,
    span: SourceSpan,
    hint?: string,
    details?: DiagnosticDetails,
  ) => void;
  readonly expect: (value: string, message: string) => Token;
  readonly expectWord: (value: string, message: string) => Token;
  readonly enter: (token?: Token) => void;
  readonly leave: () => void;
  readonly abort: () => never;
  readonly recover: () => void;
  readonly scopeError: (scope: string) => void;
  readonly id: (message?: string) => Token;
  readonly qualified: (message?: string) => AssetQualifiedName;
  readonly expression: () => ProgramExpr;
  readonly assignment: () => boolean;
  readonly finish: () => void;
  readonly finishEnd: () => SourceSpan;
  readonly word: (message: string) => string;
  readonly name: (message?: string) => string;
  readonly block: <T>(read: () => T) => T[];
  readonly blockEnd: () => SourceSpan;
  readonly valueType: () => AssetValueType;
}

export const join = (left: SourceSpan, right: SourceSpan): SourceSpan =>
  Object.freeze({ start: left.start, end: right.end });

export const valueName = (value: ProgramExpr): string | null =>
  value.kind === 'name' ? value.value : null;

/** Name of an optional value, or `fallback` when the value is absent. */
export const nameOr = (value: ProgramExpr | undefined, fallback: string): string | null =>
  value === undefined ? fallback : valueName(value);

/** Value of the first property declared under `name`. */
export const propertyValue = (
  values: readonly { readonly name: string; readonly value: ProgramExpr }[],
  name: string,
): ProgramExpr | undefined => values.find((entry) => entry.name === name)?.value;

export const badName = (token: Token): boolean =>
  token.kind !== 'identifier' ||
  token.value.includes('$') ||
  token.value.includes('/') ||
  token.value.includes('.');

/** Builds a qualified name AST node from a dotted raw name. */
export const qualifiedFromName = (name: string | null, span: SourceSpan): AssetQualifiedName =>
  Object.freeze({
    kind: 'qualified-name',
    segments: Object.freeze(name?.split('.') ?? []),
    span,
  });

/** Reads `{ ... }` with nesting accounting until `}` or EOF and returns the closing token. */
export const readBraced = (reader: AssetReader, scope: string, body: () => void): Token => {
  reader.expect('{', 'Expected { to begin ' + scope + '.');
  reader.enter();
  try {
    while (!reader.check('}') && !reader.end()) {
      body();
    }
    return reader.expect('}', 'Expected } to close ' + scope + '.');
  } finally {
    reader.leave();
  }
};

/** Diagnoses a duplicate at its opening token and consumes it for parser recovery. */
export const readSingleEntry = <T>(
  reader: AssetReader,
  previous: T | null,
  code: string,
  message: string,
  read: () => T,
  start = reader.current(),
): T => {
  if (previous !== null) reader.fail(code, message, start);
  const next = read();
  return previous ?? next;
};

export const isSnakeCase = (value: string): boolean => /^[a-z][a-z0-9_]*$/.test(value);

export const isAssignmentTokens = (tokens: readonly Token[], index: number): boolean => {
  if (tokens[index]?.kind !== 'identifier') return false;
  let next = index + 1;
  while (
    tokens[next]?.kind === 'symbol' &&
    tokens[next]?.value === '.' &&
    tokens[next + 1]?.kind === 'identifier'
  ) {
    next += 2;
  }
  return tokens[next]?.kind === 'symbol' && tokens[next]?.value === '=';
};

export const isKebabAssignmentTokens = (tokens: readonly Token[], index: number): boolean => {
  if (tokens[index]?.kind !== 'identifier') return false;
  let next = index + 1;
  let sawHyphen = false;
  while (
    tokens[next]?.kind === 'symbol' &&
    (tokens[next]?.value === '-' || tokens[next]?.value === '.') &&
    tokens[next + 1]?.kind === 'identifier'
  ) {
    if (tokens[next]?.value === '-') sawHyphen = true;
    next += 2;
  }
  return sawHyphen && tokens[next]?.kind === 'symbol' && tokens[next]?.value === '=';
};

const validatePropertySegment = (reader: AssetReader, token: Token): void => {
  if (isSnakeCase(token.value)) return;
  const snake = toSnakeCaseTrap(token.value);
  reader.failSpan(
    'asset.invalid-key',
    `Property key "${token.value}" must be snake_case in ashfox 1.`,
    token.span,
    docsHint('model'),
    snakeDetails(token.value, snake),
  );
};

export const readProperty = (reader: AssetReader): AssetPropertyDecl => {
  const start = reader.current();
  const first = reader.id('Expected a property name.');
  validatePropertySegment(reader, first);
  let name = first.value;
  while (reader.match('.')) {
    const segment = reader.id();
    validatePropertySegment(reader, segment);
    name += '.' + segment.value;
  }
  reader.expect('=', 'Expected = in a property declaration.');
  const value = reader.expression();
  reader.finish();
  return Object.freeze({ kind: 'property', name, value, span: join(start.span, value.span) });
};

export const readProperties = (reader: AssetReader, scope: string): AssetPropertyDecl[] => {
  const values: AssetPropertyDecl[] = [];
  readBraced(reader, 'a property block', () => {
    if (reader.assignment()) values.push(readProperty(reader));
    else reader.scopeError(scope);
  });
  return values;
};

const readFrame = (reader: AssetReader): AssetFrameDecl => {
  const start = reader.expectWord('frame', 'Expected frame.');
  const values = readProperties(reader, 'frame');
  readFields(reader, schemas.frame, values, start.span);
  return Object.freeze({
    kind: 'frame',
    properties: Object.freeze(values),
    span: join(start.span, reader.prevSpan()),
  });
};

export const readNamedAssignment = (reader: AssetReader, name: string): AssetQualifiedName => {
  const start = reader.current();
  reader.expectWord(name, 'Expected ' + name + '.');
  reader.expect('=', 'Expected = after ' + name + '.');
  const ref = reader.qualified('Expected a name after ' + name + '.');
  reader.finish();
  return Object.freeze({
    kind: 'qualified-name',
    segments: ref.segments,
    span: join(start.span, ref.span),
  });
};

export const HOOK_DECL_KINDS = new Set([
  'schema',
  'anchor',
  'volume',
  'cue',
  'meta',
  'zone',
  'mc_block',
]);

export const skipHookDeclaration = (reader: AssetReader): void => {
  let depth = 0;
  while (!reader.end()) {
    const tok = reader.take();
    if (tok.kind === 'symbol' && tok.value === '{') depth += 1;
    else if (tok.kind === 'symbol' && tok.value === '}') {
      if (depth <= 1) return;
      depth -= 1;
    } else if (tok.kind === 'symbol' && tok.value === ';' && depth === 0) return;
  }
};

export const readImportDecl = (reader: AssetReader, sourcePath: string): AssetImportDecl => {
  const start = reader.expectWord('import', 'Expected import.');
  const path = reader.current();
  if (path.kind !== 'string') {
    reader.fail('asset.invalid-import-path', 'Imports require a quoted relative path.', path);
  } else reader.take();
  const mode = reader.expectWord('as', 'Expected an alias or a group of imported names.');
  const alias = reader.id('Expected an import alias.');
  reader.finish();
  return Object.freeze({
    kind: 'import',
    path: path.value,
    binding: 'binding' in mode && mode.binding === 'direct' ? 'direct' : 'namespace',
    alias: alias.value,
    ref: Object.freeze({ path: sourcePath, span: path.span }),
    span: join(start.span, alias.span),
  });
};

/** Parses a `frame` block while diagnosing duplicate frames in the same declaration. */
export const readUniqueFrame = (
  reader: AssetReader,
  current: AssetFrameDecl | null,
): AssetFrameDecl => {
  if (current !== null) {
    reader.failSpan(
      'asset.duplicate-frame',
      'A declaration may contain only one frame.',
      reader.current().span,
    );
  }
  return readFrame(reader);
};

const readKebabKeyName = (tokens: readonly Token[], index: number): string => {
  let end = index + 1;
  let raw = tokens[index]!.value;
  while (
    tokens[end]?.kind === 'symbol' &&
    (tokens[end]!.value === '-' || tokens[end]!.value === '.') &&
    tokens[end + 1]?.kind === 'identifier'
  ) {
    raw += tokens[end]!.value + tokens[end + 1]!.value;
    end += 2;
  }
  return raw;
};

export const applyUnitDeclarationTokens = (
  tokens: readonly Token[],
  index: number,
  path: string,
  isOutputs: boolean,
  outputs: RawDeclaredOutput[],
  previews: RawDeclaredPreview[],
): number => {
  const res = isOutputs
    ? parseOutputsTokens(tokens, index, path)
    : parsePreviewTokens(tokens, index, path);
  if ('outputs' in res) outputs.push(...res.outputs);
  else previews.push(res.preview);
  return res.nextIndex;
};

const UNIT_SCOPE_DECLS = [
  'design',
  'socket',
  'rig',
  'skeleton',
  'mask',
  'stamp',
  'style',
  'surface',
  'component',
  'motion',
  'anchor',
  'volume',
  'cue',
  'meta',
  'zone',
  'schema',
] as const;

export const unitScopeDetails = (keyword: string) =>
  choices(keyword, UNIT_SCOPE_DECLS, 'declaration');
export const kebabDetails = (tokens: readonly Token[], index: number) => {
  const raw = readKebabKeyName(tokens, index);
  return snakeDetails(raw, toSnakeCaseTrap(raw));
};
export const freezeUnitDecl = (
  kind: AssetSourceUnit['kind'],
  id: string,
  imports: readonly AssetImportDecl[],
  declarations: readonly AssetDeclaration[],
  outputs: readonly RawDeclaredOutput[],
  previews: readonly RawDeclaredPreview[],
  waivers: import('../../../../../library/sdk/language/audit').AuditWaivers,
  traits: AssetTraits,
  look: LookBlockSpec | null,
  span: SourceSpan,
): AssetSourceUnit =>
  Object.freeze({
    kind,
    id,
    imports: Object.freeze([...imports]),
    declarations: Object.freeze([...declarations]),
    ...(kind === 'asset'
      ? {
          outputs: Object.freeze([...outputs]),
          previews: Object.freeze([...previews]),
          ...(Object.keys(waivers).length && { waivers: Object.freeze(waivers) }),
          traits,
          look,
        }
      : {}),
    span,
  }) as AssetSourceUnit;

export const consumeAssetHeader = (
  tokens: readonly Token[],
  index: number,
  take: () => Token,
  fail: (code: string, message: string, token?: Token) => void,
): boolean => {
  const header = tokens[index] ?? tokens[tokens.length - 1]!;
  const version = tokens[index + 1];
  if (
    header.kind !== 'identifier' ||
    header.value !== 'ashfox' ||
    version?.kind !== 'number' ||
    version.value !== '1'
  ) {
    fail('asset.invalid-header', 'Expected "' + ASHFOX_ASSET_GRAMMAR + '".', header);
    return false;
  }
  take();
  take();
  return true;
};

/** Freezes the final `AssetSourceParseResult` with deterministically sorted diagnostics. */
export const buildParseResult = (
  path: string,
  source: string,
  unit: AssetSourceUnit | null,
  diagnostics: readonly AssetDiagnostic[],
): AssetSourceParseResult =>
  Object.freeze({
    path,
    source,
    grammar: ASHFOX_ASSET_GRAMMAR,
    unit: diagnostics.length > 0 ? null : unit,
    diagnostics: Object.freeze(
      rootDiagnostics(
        [...diagnostics].sort(
          (a, b) => a.span.start.offset - b.span.start.offset || compareText(a.code, b.code),
        ),
      ),
    ),
  });
