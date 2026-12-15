import { SourceFailureError } from '../../source/failure';
import { failDecl } from '../../directory/declTokens';
import { createDeclarationImports, declFailure } from '@ashfox/internal-contracts';
import { readTypedDesign as readDesign } from './designReader';
import { freeze } from '../../../immutable';
import { choices, rootDiagnostics, compareText, toSnakeCaseTrap } from '@ashfox/internal-contracts';
import { sourceSpan } from '../../source/lexer';
import { docsHint, snakeDetails } from '../../source/suggest';
import {
  ASHFOX_GRAMMAR,
  ASHFOX_TOP_KINDS,
  type AshfoxAssignStmt,
  type AshfoxBareItem,
  type AshfoxBareStmt,
  type AshfoxBlock,
  type AshfoxExportDecl,
  type AshfoxFile,
  type AshfoxImportStmt,
  type AshfoxNamedBlock,
  type AshfoxParseResult,
  type AshfoxStatement,
  type AshfoxTopDecl,
  type AshfoxTopKind,
} from './blockAst';
import {
  BlockAbort,
  atEnd,
  checkSym,
  checkWord,
  countStmt,
  currentTok,
  enterDepth,
  expectIdent,
  expectSym,
  expectWord,
  failAt,
  joinSpan,
  leaveDepth,
  matchSym,
  peekTok,
  readDottedPath,
  recoverStmt,
  takeTok,
  validateSnakeKey,
  type BlockParserState,
} from './blockCursor';
import { parseExpr, parseOptionalEasing } from './blockExpr';
import { lexProgramSource, recoverUnitDiagnostics, type ProgramToken } from './lex';
import { expandStaticForTokens } from '@ashfox/internal-contracts/program';

const TOP_KIND_SET: ReadonlySet<string> = new Set(ASHFOX_TOP_KINDS);
const findKebabAssignmentEnd = (s: BlockParserState): number | null => {
  if (currentTok(s).kind !== 'identifier') return null;
  let pos = s.index + 1;
  let sawHyphen = false;
  while (
    s.tokens[pos]?.kind === 'symbol' &&
    (s.tokens[pos]!.value === '-' || s.tokens[pos]!.value === '.') &&
    s.tokens[pos + 1]?.kind === 'identifier'
  ) {
    if (s.tokens[pos]!.value === '-') sawHyphen = true;
    pos += 2;
  }
  return sawHyphen && s.tokens[pos]?.kind === 'symbol' && s.tokens[pos]!.value === '=' ? pos : null;
};

const isAssignStart = (s: BlockParserState): boolean => {
  if (currentTok(s).kind !== 'identifier') return false;
  let pos = s.index + 1;
  while (
    s.tokens[pos]?.kind === 'symbol' &&
    s.tokens[pos]!.value === '.' &&
    s.tokens[pos + 1]?.kind === 'identifier'
  ) {
    pos += 2;
  }
  return s.tokens[pos]?.kind === 'symbol' && s.tokens[pos]!.value === '=';
};

const hasTrailingBlockBrace = (s: BlockParserState, startPos: number): boolean => {
  let pos = startPos;
  while (pos < s.tokens.length) {
    const tok = s.tokens[pos]!;
    if (tok.kind === 'symbol' && tok.value === '{') return true;
    if (tok.kind === 'symbol' && (tok.value === ';' || tok.value === '=' || tok.value === '}')) {
      return false;
    }
    if (tok.kind === 'eof') return false;
    pos += 1;
  }
  return false;
};

const skipBalancedParenPos = (tokens: readonly ProgramToken[], pos: number): number | null => {
  if (tokens[pos]?.kind !== 'symbol' || tokens[pos]!.value !== '(') return pos;
  let depth = 0;
  for (let i = pos; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'symbol' && tok.value === '(') depth += 1;
    else if (tok.kind === 'symbol' && tok.value === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return null;
};

const advanceHeaderPath = (tokens: readonly ProgramToken[], start: number): number => {
  let pos = start + 1;
  while (
    tokens[pos]?.kind === 'symbol' &&
    tokens[pos]!.value === '.' &&
    tokens[pos + 1]?.kind === 'identifier'
  ) {
    pos += 2;
  }
  return pos;
};

const isNamedBlockHeader = (s: BlockParserState): boolean => {
  let pos = s.index + 1;
  if (s.tokens[pos]?.value === '{') return true;
  if (s.tokens[pos]?.value === ':') return hasTrailingBlockBrace(s, pos);
  if (s.tokens[pos]?.kind !== 'identifier') return false;
  pos = advanceHeaderPath(s.tokens, pos);
  const next = s.tokens[pos];
  if (!next) return false;
  if (next.value === '{') return true;
  const hasClause = next.value === ':';
  return hasClause ? hasTrailingBlockBrace(s, pos) : false;
};

const parseImportStmt = (s: BlockParserState, topLevel: boolean): AshfoxImportStmt => {
  const start = expectWord(s, 'import', 'Expected import.');
  if (!topLevel) {
    failAt(
      s,
      'program.invalid-import-scope',
      'Imports are only allowed at the top-level block.',
      start,
    );
  }
  const pathTok = currentTok(s);
  const pathValue = pathTok.kind === 'string' ? takeTok(s).value : '';
  if (pathTok.kind !== 'string') {
    failAt(s, 'program.invalid-import-path', 'Imports require a quoted relative path.', pathTok);
  }
  expectWord(s, 'as', 'Expected as after an import path.');
  const alias = expectIdent(s, 'Expected an import alias.');
  const semi = expectSym(s, ';', 'Imports must end with ;.');
  return freeze({
    kind: 'import',
    path: pathValue,
    alias: alias.value,
    pathSpan: pathTok.span,
    span: joinSpan(start.span, semi.span),
  });
};

const parseAssignStmt = (s: BlockParserState): AshfoxAssignStmt => {
  const path = readDottedPath(s, true, 'Expected a snake_case property key.');
  expectSym(s, '=', 'Expected = in an assignment.');
  const value = parseExpr(s, s.model === 'camera' && path.value === 'preset');
  const easing = s.model || value.kind === 'transition' ? null : parseOptionalEasing(s);
  // Camera values are checked before the terminating separator.
  const semi =
    s.model === 'camera' ? currentTok(s) : expectSym(s, ';', 'Assignments must end with ;.');
  return freeze({
    kind: 'assign',
    ...(s.model ? { keySpan: path.span } : {}),
    path: path.value,
    segments: path.segments,
    value,
    easing,
    span: joinSpan(path.span, semi.span),
  });
};

export const parseNamedBlock = (s: BlockParserState): AshfoxNamedBlock => {
  const kindTok = expectIdent(s, 'Expected block keyword.');
  validateSnakeKey(s, kindTok);
  const hasName = !checkSym(s, '{') && (s.model ? s.model === 'preview' : !checkSym(s, ':'));
  if (s.model && hasName && currentTok(s).kind !== 'identifier')
    failDecl(s.path, 'Expected preview view name or "{"', currentTok(s).span);
  const header = currentTok(s).span;
  const name = hasName ? readDottedPath(s, false, 'Expected a block name.').value : null;
  const typeRef =
    !s.model && matchSym(s, ':') ? readDottedPath(s, false, 'Expected a type reference.') : null;
  const block = parseBlock(s, null);
  return freeze({
    kind: 'named-block',
    ...(s.model ? { keySpan: kindTok.span } : {}),
    blockKind: kindTok.value,
    name,
    typeRef: typeRef?.value ?? null,
    typedDesign: kindTok.value === 'design' && typeRef ? readDesign(s, typeRef, block, name) : null,
    block,
    span: joinSpan(s.model === 'preview' ? header : kindTok.span, block.span),
  });
};

const parseExportDecl = (s: BlockParserState): AshfoxExportDecl => {
  const start = expectWord(s, 'export', 'Expected export.');
  if (currentTok(s).kind !== 'identifier' || !isNamedBlockHeader(s)) {
    failAt(s, 'program.expected-named-block', 'export must precede a named block declaration.');
  }
  const declaration = parseNamedBlock(s);
  return freeze({
    kind: 'export',
    declaration,
    span: joinSpan(start.span, declaration.span),
  });
};

const readBareItem = (s: BlockParserState, kind: string, items: AshfoxBareItem[]): void => {
  if (checkSym(s, '=') || checkSym(s, ':')) {
    const sym = takeTok(s);
    items.push(freeze({ kind: 'symbol', value: sym.value as '=' | ':', span: sym.span }));
    return;
  }
  // `field name? : type;` marks an optional hook schema field; `?` is legal only there.
  if (kind === 'field' && items.length === 1 && checkSym(s, '?')) {
    const sym = takeTok(s);
    items.push(freeze({ kind: 'symbol', value: '?', span: sym.span }));
    return;
  }
  if (!s.model && kind === 'use' && items.length === 0) {
    const path = readDottedPath(s, false, 'Expected component name.');
    items.push(freeze({ kind: 'expr', value: freeze({ kind: 'path', ...path }) }));
    const afterParen = checkSym(s, '(') ? skipBalancedParenPos(s.tokens, s.index) : null;
    while (afterParen !== null && s.index < afterParen) takeTok(s);
    return;
  }
  const expr = parseExpr(s);
  if (expr.kind === 'path' && checkSym(s, '=')) {
    validateSnakeKey(s, {
      kind: 'identifier',
      value: expr.segments[0]!,
      span: expr.span,
    });
  }
  items.push(freeze({ kind: 'expr', value: expr }));
};

const moreBareItems = (s: BlockParserState, count: number, keys?: Set<string>) => {
  if (!keys) return !checkSym(s, '{') && !checkSym(s, ';') && !checkSym(s, '}') && !atEnd(s);
  if (count % 3 === 1 && !checkSym(s, '=')) expectSym(s, '=', 'Expected output assignment.');
  if (count % 3 !== 0) return true;
  if (s.truncated || checkSym(s, ';')) return false;
  const tok = currentTok(s);
  if (tok.kind !== 'identifier') failDecl(s.path, 'Expected output attribute name');
  s.truncated = keys.has(tok.value);
  keys.add(tok.value);
  return true;
};

const parseBareStmt = (s: BlockParserState): AshfoxBareStmt => {
  const kindTok = expectIdent(s, 'Expected a statement keyword.');
  validateSnakeKey(s, kindTok);
  const items: AshfoxBareItem[] = [];
  const keys = s.model ? new Set<string>() : undefined;
  while (moreBareItems(s, items.length, keys)) readBareItem(s, kindTok.value, items);
  if (kindTok.value === 'check' && checkSym(s, '{'))
    failAt(s, 'design.invalid-check', 'Expected a semicolon after the design check.');
  const semi = s.truncated ? currentTok(s) : expectSym(s, ';', 'Statements must end with ";".');
  return freeze({
    kind: 'bare',
    stmtKind: kindTok.value,
    items: freeze(items),
    span: joinSpan(kindTok.span, semi.span),
  });
};

const kebabSlice = (s: BlockParserState, endPos: number): string => {
  let raw = '';
  for (let i = s.index; i < endPos; i += 1) raw += s.tokens[i]!.value;
  return raw;
};

const declarationStatement = (s: BlockParserState) => {
  const tok = currentTok(s);
  if (!s.depth)
    return s.model === 'outputs' && isAssignStart(s) ? parseAssignStmt(s) : parseNamedBlock(s);
  if (s.model === 'outputs') {
    if (tok.kind !== 'identifier') failDecl(s.path, 'Expected output format name');
    return parseBareStmt(s);
  }
  if (tok.kind !== 'identifier')
    failDecl(
      s.path,
      s.model === 'preview' ? 'Expected preview field name' : 'Expected camera field',
      tok.span,
    );
  const next = peekTok(s);
  const nested = next.kind === 'symbol' && next.value === '{';
  if (s.model === 'preview' && tok.value === 'camera' && nested) {
    s.model = 'camera';
    const stmt = parseNamedBlock(s);
    s.model = 'preview';
    return stmt;
  }
  return parseAssignStmt(s);
};

export const parseStatement = (s: BlockParserState, topLevel: boolean): AshfoxStatement | null => {
  countStmt(s);
  if (s.model) return declarationStatement(s);
  const kebabEnd = findKebabAssignmentEnd(s);
  if (kebabEnd !== null) {
    const bad = currentTok(s);
    const raw = kebabSlice(s, kebabEnd);
    const snake = toSnakeCaseTrap(raw);
    failAt(
      s,
      'program.invalid-key',
      `Property key "${raw}" cannot use kebab-case; use snake_case.`,
      bad,
      docsHint('model'),
      snakeDetails(raw, snake),
    );
    recoverStmt(s);
    return null;
  }
  if (checkWord(s, 'import') && !isAssignStart(s)) return parseImportStmt(s, topLevel);
  if (checkWord(s, 'export') && !isAssignStart(s)) return parseExportDecl(s);
  if (currentTok(s).kind === 'identifier') {
    if (isAssignStart(s)) return parseAssignStmt(s);
    if (isNamedBlockHeader(s)) return parseNamedBlock(s);
    return parseBareStmt(s);
  }
  failAt(s, 'program.unexpected-token', `Unexpected token "${currentTok(s).value}".`);
  recoverStmt(s);
  return null;
};

const finishDeclarationField = (s: BlockParserState) => {
  const max = s.maxFields;
  // A nested camera and a scalar camera field may coexist. Only assignments count toward the schema limit.
  const keys = new Set<string | null>();
  return (stmt: AshfoxStatement) => {
    if (s.model === 'camera') expectSym(s, ';', 'Assignments must end with ;.');
    if (!max) return s.truncated;
    const key = stmt.kind === 'assign' ? stmt.path : null;
    s.truncated ||= keys.has(key) || keys.add(key).size > max + Number(keys.has(null));
    return s.truncated;
  };
};

type ImportScope = ReturnType<typeof createDeclarationImports>;
const readStatements = (
  s: BlockParserState,
  aliases: ImportScope | null,
  statements: AshfoxStatement[],
) => {
  const finishField = s.model && finishDeclarationField(s);
  let sawNonImport = false;
  while (!checkSym(s, '}') && !atEnd(s)) {
    const before = s.index;
    const stmt = parseStatement(s, aliases !== null);
    if (s.index === before) takeTok(s);
    if (!stmt) continue;
    if (stmt.kind === 'import' && sawNonImport) {
      failAt(
        s,
        'program.import-order',
        'All import statements must appear at the top of the declaration block.',
        { kind: 'identifier', value: 'import', span: stmt.span },
      );
    }
    if (stmt.kind === 'import') aliases?.add(stmt.alias);
    else sawNonImport = true;
    statements.push(stmt);
    if (finishField?.(stmt)) break;
  }
};
const parseBlock = (s: BlockParserState, aliases: ImportScope | null): AshfoxBlock => {
  const open = expectSym(s, '{', 'Expected { to begin a block.');
  enterDepth(s, open);
  const statements: AshfoxStatement[] = [];
  try {
    readStatements(s, aliases, statements);
  } catch (error) {
    if (s.model !== 'camera' || !(error instanceof SourceFailureError)) throw error;
    // Let the camera reader check the parsed fields before reporting a later syntax error.
    s.truncated = error;
  } finally {
    leaveDepth(s);
  }
  const close = s.truncated ? currentTok(s) : expectSym(s, '}', 'Expected } to close a block.');
  return freeze({
    kind: 'block',
    statements: freeze(statements),
    span: joinSpan(open.span, close.span),
    ...(s.truncated instanceof Error ? { error: s.truncated } : {}),
  });
};

type FileState = BlockParserState & { readonly imports: ImportScope };
const parseTopDecl = (s: FileState): AshfoxTopDecl | null => {
  const kindTok = currentTok(s);
  if (kindTok.kind !== 'identifier' || !TOP_KIND_SET.has(kindTok.value)) {
    failAt(
      s,
      'program.expected-top-decl',
      `Top-level declaration must be module, model, sprite, sound, structure, or vfx.`,
      kindTok,
      docsHint('model'),
      choices(kindTok.value, ASHFOX_TOP_KINDS, 'unit'),
    );
    return null;
  }
  takeTok(s);
  const nameTok = expectIdent(s, 'Expected top-level declaration name.');
  const block = parseBlock(s, s.imports);
  return freeze({
    kind: kindTok.value as AshfoxTopKind,
    name: nameTok.value,
    block,
    span: joinSpan(kindTok.span, block.span),
  });
};

const parseFile = (s: FileState): AshfoxFile | null => {
  const header = currentTok(s);
  const version = peekTok(s);
  if (
    header.kind !== 'identifier' ||
    header.value !== 'ashfox' ||
    version.kind !== 'number' ||
    version.value !== '1'
  ) {
    failAt(s, 'program.invalid-header', `Expected "${ASHFOX_GRAMMAR}".`, header);
    return null;
  }
  takeTok(s);
  takeTok(s);
  const top = parseTopDecl(s);
  if (top === null) return null;
  if (!atEnd(s)) {
    failAt(s, 'program.trailing-source', 'Only one top-level declaration is allowed per file.');
  }
  return freeze({
    grammar: ASHFOX_GRAMMAR,
    top,
    span: joinSpan(header.span, top.span),
  });
};

export const parseAshfoxTokens = (
  tokens: readonly ProgramToken[],
  source: string,
  path = 'main.ashfox',
): AshfoxParseResult => {
  const expanded = expandStaticForTokens(tokens);
  if (expanded.diagnostics.length > 0) {
    return freeze({
      path,
      source,
      grammar: ASHFOX_GRAMMAR,
      file: null,
      diagnostics: freeze(
        rootDiagnostics(expanded.diagnostics).map((entry) => freeze({ ...entry, path })),
      ),
    });
  }
  const state: FileState = {
    tokens: expanded.tokens,
    imports: createDeclarationImports(),
    path,
    diagnostics: [],
    index: 0,
    depth: 0,
    statements: 0,
  };
  let file: AshfoxFile | null = null;
  try {
    file = parseFile(state);
  } catch (error) {
    if (!(error instanceof BlockAbort)) {
      failAt(state, 'program.parser-failure', 'Source could not be parsed safely.');
    }
  }
  if (state.diagnostics.length > 0) file = null;
  const diagnostics = [...state.diagnostics].sort(
    (a, b) => a.span.start.offset - b.span.start.offset || compareText(a.code, b.code),
  );
  return freeze({
    path,
    source,
    grammar: ASHFOX_GRAMMAR,
    file,
    diagnostics: freeze(rootDiagnostics(diagnostics)),
  });
};

export const parseAshfoxProgram = (source: string, path = 'main.ashfox'): AshfoxParseResult =>
  parseLexedProgram(lexProgramSource(source), source, path);

export const parseLexedProgram = (
  lexical: ReturnType<typeof lexProgramSource>,
  source: string,
  path: string,
): AshfoxParseResult => {
  const tokenLimit = 32_000;
  if (lexical.diagnostics.length > 0) {
    return freeze({
      path,
      source,
      grammar: ASHFOX_GRAMMAR,
      file: null,
      diagnostics: freeze(
        recoverUnitDiagnostics(
          lexical,
          tokenLimit,
          () => parseAshfoxTokens(lexical.tokens, source, path).diagnostics,
        ).map((entry) => freeze({ ...entry, path })),
      ),
    });
  }
  if (lexical.tokens.length > tokenLimit) {
    return freeze({
      path,
      source,
      grammar: ASHFOX_GRAMMAR,
      file: null,
      diagnostics: freeze([
        freeze({
          ...declFailure(
            'program.token-limit',
            'Source contains too many tokens.',
            sourceSpan(source, 0, source.length),
          ),
          path,
        }),
      ]),
    });
  }
  return parseAshfoxTokens(lexical.tokens, source, path);
};
