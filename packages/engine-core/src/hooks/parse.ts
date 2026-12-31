import { rootDiagnostics, type DiagnosticDetails } from '@ashfox/internal-contracts';
import {
  createHookDiagnostic,
  type HookDiagnostic,
  type HookEnclosure,
  type HookParseResult,
  type HookSourceSpan,
  type HookSourceUnit,
  type HookUnitKind,
} from './contract';
import { lexProgramSource } from '../project/program/syntax/lex';
import { expandStaticForTokens } from '@ashfox/internal-contracts/program';
import { buildEnclosure, readHookBody } from './parseBody';
import {
  fail,
  parseSchemaDecl,
  readHookStatement,
  ParseRecoveryError,
  peek,
  readMinecraftTarget,
  readIdent,
  readQualified,
  spanFrom,
  take,
  toHookSpan,
  type ParseState,
} from './parseHelpers';

interface HookParseOptions {
  readonly allowHostStatements?: boolean;
  readonly structure?: boolean;
}

const UNIT_KINDS = new Set<string>(['module', 'structure', 'model', 'sprite', 'sound', 'vfx']);

const readDeclHead = (state: ParseState, kw: string) => {
  const start = take(state, kw);
  const id = readIdent(state, `${kw} id`).value;
  take(state, ':');
  const schema = readQualified(state, 'schema id').value;
  return { start, id, schema, body: readHookBody(state, kw === 'meta' ? 'meta' : 'anchor') };
};

const skipOptionalImportParams = (state: ParseState, fallbackEnd: ReturnType<typeof peek>) => {
  if (peek(state).value !== '{') return take(state, ';');
  take(state, '{');
  let depth = 1;
  let end = fallbackEnd;
  while (peek(state).kind !== 'eof' && depth > 0) {
    const t = take(state);
    if (t.value === '{') depth += 1;
    else if (t.value === '}') {
      depth -= 1;
      if (depth === 0) end = t;
    }
  }
  return peek(state).value === ';' ? take(state, ';') : end;
};

type HostState = ParseState & Pick<HookParseOptions, 'structure'>;

/** A keyword before a name opens a declaration. Before `=` it is a property. */
const declares = (state: ParseState, ...keywords: readonly string[]) =>
  keywords.includes(peek(state).value) && peek(state, 1).kind === 'identifier';

/** A component is a host block; only its volumes are hook declarations, in model units. */
const parseComponentBody = (state: HostState): void => {
  take(state);
  const component = take(state).value;
  take(state, '{');
  const body: HostState = { ...state, unitKind: 'model', volumes: [] };
  while (peek(body).kind !== 'eof' && peek(body).value !== '}') {
    readHookStatement(body, () =>
      peek(body).value === 'volume' ? DECL_PARSERS.volume!(body) : skipHostStatement(body),
    );
  }
  if (peek(body).value === '}') take(body, '}');
  state.offset = body.offset;
  for (const volume of body.volumes)
    state.componentVolumes.push(Object.freeze({ ...volume, component }));
};

const skipHostStatement = (state: HostState): void => {
  const first = peek(state);
  if (declares(state, 'component')) return parseComponentBody(state);
  if (declares(state, 'floor', 'room')) {
    const kind = take(state).value as 'floor' | 'room';
    const id = take(state).value;
    if (peek(state).value === ':') {
      take(state);
      readQualified(state, 'schema id');
    }
    take(state, '{');
    state.parentStack.push(Object.freeze({ kind, id }));
    while (peek(state).kind !== 'eof' && peek(state).value !== '}') {
      readHookStatement(state, () => parseStatement(state));
    }
    if (peek(state).value === '}') take(state, '}');
    state.parentStack.pop();
    return;
  }
  const group = state.structure && ['prefab', 'repeat', 'mirror'].includes(first.value);
  let depth = 0;
  while (peek(state).kind !== 'eof') {
    if (group && depth > 0 && declares(state, 'anchor', 'floor', 'room', 'target')) {
      const nested = { ...state, unitKind: 'structure' as const };
      readHookStatement(nested, () => parseStatement(nested));
      state.offset = nested.offset;
      continue;
    }
    const tok = take(state);
    if (tok.value === '{') depth += 1;
    else if (tok.value === '}') {
      if (depth <= 1) return;
      depth -= 1;
    } else if (tok.value === ';' && depth === 0) return;
  }
};

const parseImportDecl = (state: ParseState): void => {
  const start = take(state, 'import');
  const pathTok = peek(state);
  if (pathTok.kind !== 'string') {
    return fail(state, 'hooks.syntax', 'Expected import path string.', pathTok);
  }
  const path = take(state).value;
  take(state, 'as');
  const alias = readIdent(state, 'import alias').value;
  const end = skipOptionalImportParams(state, peek(state, -1));
  state.imports.push(Object.freeze({ path, alias, span: spanFrom(state, start, end) }));
};

const DECL_PARSERS: Readonly<Record<string, (state: ParseState) => void>> = {
  import: parseImportDecl,
  schema: (s) => parseSchemaDecl(s, false),
  anchor: (state) => {
    const { start, id, schema, body } = readDeclHead(state, 'anchor');
    state.anchors.push(
      Object.freeze({
        kind: 'anchor',
        id,
        schema,
        ...(body.parent ? { parent: body.parent } : {}),
        ...(body.atVec ? { at: body.atVec } : {}),
        space: body.space,
        ...(body.facing ? { facing: body.facing } : {}),
        ...(body.normal ? { normal: body.normal } : {}),
        ...(body.rotate ? { rotate: body.rotate } : {}),
        ...(body.mcBlock ? { mcBlock: body.mcBlock } : {}),
        props: Object.freeze(body.props),
        span: spanFrom(state, start, body.end),
      }),
    );
  },
  volume: (state) => {
    const { start, id, schema, body } = readDeclHead(state, 'volume');
    const enclosure = buildEnclosure(body);
    state.volumes.push(
      Object.freeze({
        kind: 'volume',
        id,
        schema,
        ...(body.parent ? { parent: body.parent } : {}),
        ...(body.fromVec ? { from: body.fromVec } : {}),
        ...(body.toVec ? { to: body.toVec } : {}),
        space: body.space,
        ...(body.rotate ? { rotate: body.rotate } : {}),
        ...(enclosure ? { enclosure } : {}),
        ...(body.mcBlock ? { mcBlock: body.mcBlock } : {}),
        props: Object.freeze(body.props),
        span: spanFrom(state, start, body.end),
      }),
    );
  },
  cue: (state) => {
    const { start, id, schema, body } = readDeclHead(state, 'cue');
    state.cues.push(
      Object.freeze({
        kind: 'cue',
        id,
        schema,
        ...(body.clip ? { clip: body.clip } : {}),
        ...(body.atNum !== undefined ? { at: body.atNum } : {}),
        ...(body.fromNum !== undefined ? { from: body.fromNum } : {}),
        ...(body.toNum !== undefined ? { to: body.toNum } : {}),
        ...(body.frame !== undefined ? { frame: body.frame } : {}),
        props: Object.freeze(body.props),
        span: spanFrom(state, start, body.end),
      }),
    );
  },
  meta: (state) => {
    const { start, id, schema, body } = readDeclHead(state, 'meta');
    state.meta.push(
      Object.freeze({
        kind: 'meta',
        id,
        schema,
        ...(body.target ? { target: body.target } : {}),
        props: Object.freeze(body.props),
        span: spanFrom(state, start, body.end),
      }),
    );
  },
  zone: (state) => {
    const start = take(state, 'zone');
    const id = readIdent(state, 'zone id').value;
    let schema: string | undefined;
    if (peek(state).value === ':') {
      take(state, ':');
      schema = readQualified(state, 'schema id').value;
    }
    const body = readHookBody(state);
    const enclosure: HookEnclosure =
      buildEnclosure(body) ?? Object.freeze({ kind: 'enclosed', enclosed: true });
    state.zones.push(
      Object.freeze({
        kind: 'zone',
        id,
        ...(schema ? { schema } : {}),
        ...(body.parent ? { parent: body.parent } : {}),
        ...(body.fromVec ? { from: body.fromVec } : {}),
        ...(body.toVec ? { to: body.toVec } : {}),
        enclosure,
        ...(body.shape ? { shape: body.shape } : {}),
        props: Object.freeze(body.props),
        span: spanFrom(state, start, body.end),
      }),
    );
  },
  target: (state) => {
    const start = take(state, 'target');
    const targetId = readIdent(state, 'hook target id').value;
    const blockState = readMinecraftTarget(state);
    state.mcBlocks.push(
      Object.freeze({
        kind: 'target',
        targetId,
        blockState,
        span: spanFrom(state, start, peek(state, -1)),
      }),
    );
  },
};

const parseStatement = (state: ParseState): void => {
  const tok = peek(state);
  if (tok.value === 'export') {
    take(state, 'export');
    if (peek(state).value === 'schema') parseSchemaDecl(state, true);
    else if (state.allowHostStatements) skipHostStatement(state);
    else fail(state, 'hooks.syntax', `Expected schema after export, got "${peek(state).value}".`);
    return;
  }
  const handler = DECL_PARSERS[tok.value];
  if (handler) handler(state);
  else if (state.allowHostStatements) skipHostStatement(state);
  else fail(state, 'hooks.syntax', `Unexpected declaration "${tok.value || 'EOF'}".`, tok);
};

const parseHeaderAndUnit = (state: ParseState): boolean => {
  if (peek(state).value === 'ashfox') {
    take(state);
    const ver = peek(state);
    if (ver.kind !== 'number' || ver.value !== '1') {
      return fail(state, 'hooks.syntax', 'Expected version 1 after "ashfox".', ver);
    }
    state.header = `ashfox ${take(state).value}`;
  }
  while (peek(state).value === 'import') parseImportDecl(state);
  const next = peek(state);
  if (next.kind === 'identifier' && UNIT_KINDS.has(next.value)) {
    state.unitKind = take(state).value as HookUnitKind;
    state.unitId = readIdent(state, 'unit id').value;
    take(state, '{');
    return true;
  }
  return false;
};

const parseUnitStatements = (state: ParseState, wrapped: boolean): void => {
  while (peek(state).kind !== 'eof' && !(wrapped && peek(state).value === '}')) {
    readHookStatement(state, () => parseStatement(state));
  }
  if (wrapped && peek(state).value === '}') take(state, '}');
};

const toHookSourceUnit = (state: ParseState): HookSourceUnit =>
  Object.freeze({
    header: state.header,
    unitKind: state.unitKind,
    id: state.unitId,
    file: state.file,
    imports: Object.freeze(state.imports),
    schemas: Object.freeze(state.schemas),
    anchors: Object.freeze(state.anchors),
    volumes: Object.freeze(state.volumes),
    componentVolumes: Object.freeze(state.componentVolumes),
    cues: Object.freeze(state.cues),
    meta: Object.freeze(state.meta),
    zones: Object.freeze(state.zones),
    mcBlocks: Object.freeze(state.mcBlocks),
  });

const toHookDiags = (
  source: string,
  file: string,
  diags: readonly (DiagnosticDetails & {
    readonly code: string;
    readonly message: string;
    readonly span:
      | HookSourceSpan
      | { readonly start: HookSourceSpan['start']; readonly end: HookSourceSpan['end'] };
  })[],
): HookDiagnostic[] =>
  diags.map((d) =>
    createHookDiagnostic(
      d.code,
      d.message,
      toHookSpan(file, d.span),
      source.slice(d.span.start.offset, d.span.end.offset) || 'EOF',
      { details: d },
    ),
  );

/** Parse hooks declarations, schema exports, zones, and target overrides from `ashfox 1` source. */
export const parseHooksSource = (
  source: string,
  file = 'hooks.ashfox',
  options?: HookParseOptions,
): HookParseResult => {
  const lexed = lexProgramSource(source);
  const expanded = lexed.diagnostics.length === 0 ? expandStaticForTokens(lexed.tokens) : null;
  const lexDiags = toHookDiags(source, file, lexed.diagnostics);
  const hookDiags = expanded ? toHookDiags(source, file, expanded.diagnostics) : [];
  const state: HostState = {
    structure: options?.structure,
    file,
    tokens: expanded && expanded.diagnostics.length === 0 ? expanded.tokens : lexed.tokens,
    diagnostics: [...lexDiags, ...hookDiags],
    allowHostStatements: options?.allowHostStatements ?? false,
    parentStack: [],
    offset: 0,
    header: null,
    unitKind: 'hooks',
    unitId: file.replace(/^.*\//, '').replace(/\.ashfox$/, ''),
    imports: [],
    schemas: [],
    anchors: [],
    volumes: [],
    componentVolumes: [],
    cues: [],
    meta: [],
    zones: [],
    mcBlocks: [],
  };
  let wrapped = false;
  try {
    wrapped = parseHeaderAndUnit(state);
  } catch (err) {
    if (!(err instanceof ParseRecoveryError)) throw err;
  }
  parseUnitStatements(state, wrapped);
  return Object.freeze({
    ok: state.diagnostics.length === 0,
    unit: toHookSourceUnit(state),
    diagnostics: Object.freeze(rootDiagnostics(state.diagnostics)),
  });
};
