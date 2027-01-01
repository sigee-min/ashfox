import { compareText } from '@ashfox/internal-contracts';
import { lexProgramSource, type ProgramToken } from '../project/program/syntax/lex';
import { sha256Digest } from '../provenance/digest';
import type { HookSourceSpan } from './contract';
import { parseHooksSource } from './parse';

export interface ModularityFileInput {
  readonly path: string;
  readonly source: string;
}

type ImportRec = { path: string; alias: string; span: HookSourceSpan };
export type SchemaRec = { name: string; ns: string; inline: boolean; span: HookSourceSpan };
type BlockRec = {
  kind: string;
  id: string;
  hash: string;
  span: HookSourceSpan;
};
type FileScan = {
  file: string;
  unitKind: string;
  unitId: string;
  imports: ImportRec[];
  schemas: SchemaRec[];
  blocks: BlockRec[];
  usedAliases: string[];
  qualRefs: string[];
  localRefs: string[];
  /** Volumes of a module, which has no model frame, outside a component, room or floor. */
  freeVolumes: { id: string; span: HookSourceSpan }[];
};
/** All the guard reads of one file: plain data that depends on its path and source alone. */
export type FileFacts = { readonly [K in keyof FileScan]: Readonly<FileScan[K]> };

const UNIT_KINDS = new Set('module model sprite sound structure vfx hooks'.split(' '));
const HOOK_KINDS = new Set('anchor volume cue meta zone'.split(' '));
const NAMED_BLOCKS = new Set('prefab voice seq resource surface component stamp'.split(' '));
const CONTAINER_BLOCKS = new Set(
  'floor room facade bone motion rig skeleton surface component element emitter seq'.split(' '),
);
const DECL_KW = new Set([
  ...'module model sprite sound structure vfx hooks schema room floor'.split(' '),
  ...HOOK_KINDS,
  ...NAMED_BLOCKS,
]);
const VALUE_PREV = new Set('= ( [ , : + - * / %'.split(' '));

export const normalizeWorkspacePath = (rawPath: string): string => {
  const segs: string[] = [];
  for (const part of rawPath.replace(/\\/g, '/').trim().split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..')
      segs.length > 0 && segs[segs.length - 1] !== '..' ? segs.pop() : segs.push(part);
    else segs.push(part);
  }
  return segs.join('/');
};

export const resolveImport = (
  importer: string,
  spec: string,
  known: ReadonlySet<string>,
): string => {
  const dir = importer.includes('/') ? importer.slice(0, importer.lastIndexOf('/')) : '';
  const norm = normalizeWorkspacePath(dir ? `${dir}/${spec}` : spec);
  if (known.has(norm)) return norm;
  return !norm.endsWith('.ashfox') && known.has(`${norm}.ashfox`) ? `${norm}.ashfox` : norm;
};

const spanOf = (file: string, first: ProgramToken, last: ProgramToken): HookSourceSpan =>
  Object.freeze({ file, start: first.span.start, end: last.span.end });

const isSymbol = (tok: ProgramToken | undefined, value: string): boolean =>
  tok?.kind === 'symbol' && tok.value === value;

const matchBrace = (tokens: readonly ProgramToken[], openIdx: number): number => {
  let depth = 0;
  for (let idx = openIdx; idx < tokens.length; idx += 1) {
    if (isSymbol(tokens[idx], '{')) depth += 1;
    else if (isSymbol(tokens[idx], '}') && --depth === 0) return idx;
  }
  return tokens.length - 1;
};

const paletteHash = (body: readonly ProgramToken[]): string => {
  const entries: string[] = [];
  let cur: ProgramToken[] = [];
  let depth = 0;
  for (const tok of body) {
    if (tok.kind === 'symbol' && '{(['.includes(tok.value)) depth += 1;
    else if (tok.kind === 'symbol' && '})]'.includes(tok.value)) depth = Math.max(0, depth - 1);
    if (depth === 0 && tok.kind === 'symbol' && tok.value === ';') {
      if (cur.length > 0) entries.push(cur.map((t) => `${t.kind}:${t.value}`).join('|'));
      cur = [];
    } else cur.push(tok);
  }
  if (cur.length > 0) entries.push(cur.map((t) => `${t.kind}:${t.value}`).join('|'));
  return sha256Digest(`palette{${entries.sort(compareText).join(';')}}`);
};

const blockHash = (kind: string, tokens: readonly ProgramToken[], idIdx: number | null): string => {
  if (kind === 'palette') {
    const open = tokens.findIndex((t) => t.kind === 'symbol' && t.value === '{');
    if (open >= 0 && tokens.length - 1 > open) return paletteHash(tokens.slice(open + 1, -1));
  }
  const ser = tokens
    .map((t, i) => (i === idIdx ? 'identifier:<ID>' : `${t.kind}:${t.value}`))
    .join('|');
  return sha256Digest(`${kind}:${ser}`);
};

const unitHeader = (tokens: readonly ProgramToken[]) => {
  const idx = tokens[0]?.value === 'ashfox' && tokens[1]?.value === '1' ? 2 : 0;
  const [decl, name, brace] = [tokens[idx], tokens[idx + 1], tokens[idx + 2]];
  if (
    decl?.kind === 'identifier' &&
    UNIT_KINDS.has(decl.value) &&
    name?.kind === 'identifier' &&
    isSymbol(brace, '{')
  ) {
    return {
      unitKind: decl.value,
      unitId: name.value,
      bodyStart: idx + 3,
      bodyEnd: matchBrace(tokens, idx + 2),
    };
  }
  return { unitKind: 'hooks', unitId: '', bodyStart: idx, bodyEnd: tokens.length };
};

const stmtEnd = (tokens: readonly ProgramToken[], start: number, limit: number): number => {
  for (let idx = start; idx < limit; idx += 1) {
    if (tokens[idx]!.kind === 'symbol' && tokens[idx]!.value === ';') return idx;
    if (tokens[idx]!.kind === 'symbol' && tokens[idx]!.value === '{')
      return Math.min(limit - 1, matchBrace(tokens, idx));
  }
  return Math.max(start, limit - 1);
};

const readImport = (tokens: readonly ProgramToken[], idx: number, f: FileScan): number | null => {
  const [p, asTok, alias] = [tokens[idx + 1], tokens[idx + 2], tokens[idx + 3]];
  if (p?.kind !== 'string' || asTok?.value !== 'as' || alias?.kind !== 'identifier') return null;
  const end = tokens[idx + 4]?.value === ';' ? idx + 4 : idx + 3;
  f.imports.push({
    path: p.value,
    alias: alias.value,
    span: spanOf(f.file, tokens[idx]!, tokens[end]!),
  });
  return end;
};

const readSchema = (tokens: readonly ProgramToken[], idx: number, f: FileScan): number | null => {
  const name = tokens[idx + 1];
  if (name?.kind !== 'identifier') return null;
  const end = stmtEnd(tokens, idx, tokens.length);
  f.schemas.push({
    name: name.value,
    ns: f.unitKind === 'module' ? f.unitId : '',
    inline: f.unitKind !== 'module',
    span: spanOf(f.file, tokens[idx]!, tokens[end]!),
  });
  return end;
};

const MIN_BOILERPLATE_TOKENS = 10;

const scanBlockStmt = (
  tokens: readonly ProgramToken[],
  kwIdx: number,
  blockEnd: number,
  f: FileScan,
  previous: BlockRec | undefined,
): BlockRec | undefined => {
  const head = tokens[kwIdx]!.value;
  const kind = head === 'resource' ? (tokens[kwIdx + 3]?.value ?? head) : head;
  const slice = tokens.slice(kwIdx, blockEnd + 1);
  const open = slice.findIndex((t) => isSymbol(t, '{'));
  if (CONTAINER_BLOCKS.has(kind) && open >= 0) scanRange(tokens, kwIdx + open + 1, blockEnd, f);
  const placement =
    f.unitKind === 'structure' &&
    (head === 'anchor' || head === 'volume') &&
    open >= 0 &&
    !slice.some((t, i) => i > open && isSymbol(t, '{'));
  const isStampCall =
    kind === 'stamp' && !slice.some((t) => t.kind === 'identifier' && t.value === 'size');
  if (
    (!placement && slice.length < MIN_BOILERPLATE_TOKENS) ||
    isStampCall ||
    kind.endsWith('_contract')
  )
    return undefined;

  const idIdx = head === 'palette' ? null : 1;
  const current = {
    kind,
    id: idIdx === null ? head : slice[idIdx]!.value,
    hash: blockHash(kind, slice, idIdx),
    span: spanOf(f.file, slice[0]!, tokens[blockEnd]!),
  };
  if (!placement) {
    f.blocks.push(current);
    return undefined;
  }
  // Each adjacent pair covers one edge of the run, including matches inside longer runs.
  if (previous) {
    f.blocks.push({
      kind: 'placement',
      id: previous.id,
      hash: sha256Digest(`${previous.hash}:${current.hash}`),
      span: { ...previous.span, end: current.span.end },
    });
  }
  return current;
};

const scanKeyword = (
  tokens: readonly ProgramToken[],
  kwIdx: number,
  end: number,
  f: FileScan,
): number => {
  const kw = tokens[kwIdx]!;
  if (kw.value === 'import') return (readImport(tokens, kwIdx, f) ?? kwIdx) + 1;
  if (kw.value === 'schema') return (readSchema(tokens, kwIdx, f) ?? kwIdx) + 1;
  const hasName = tokens[kwIdx + 1]?.kind === 'identifier';
  if (CONTAINER_BLOCKS.has(kw.value) && hasName) {
    const open = tokens.slice(kwIdx, end).findIndex((t) => isSymbol(t, '{'));
    if (open >= 0) {
      const close = Math.min(end - 1, matchBrace(tokens, kwIdx + open));
      scanRange(tokens, kwIdx + open + 1, close, f);
      return close + 1;
    }
  }
  return kwIdx + 1;
};

const scanRange = (
  tokens: readonly ProgramToken[],
  start: number,
  end: number,
  f: FileScan,
): void => {
  let idx = start;
  let previous: BlockRec | undefined;
  while (idx < end) {
    const kwIdx =
      tokens[idx]?.kind === 'identifier' && tokens[idx]!.value === 'export' ? idx + 1 : idx;
    const kw = tokens[kwIdx];
    if (
      kw?.kind === 'identifier' &&
      ((kw.value === 'palette' && isSymbol(tokens[kwIdx + 1], '{')) ||
        ((HOOK_KINDS.has(kw.value) || NAMED_BLOCKS.has(kw.value)) &&
          tokens[kwIdx + 1]?.kind === 'identifier'))
    ) {
      const blockEnd = stmtEnd(tokens, kwIdx, end);
      previous = scanBlockStmt(tokens, kwIdx, blockEnd, f, previous);
      idx = blockEnd + 1;
    } else {
      previous = undefined;
      idx = kw?.kind === 'identifier' ? scanKeyword(tokens, kwIdx, end, f) : idx + 1;
    }
  }
};

const note = (names: string[], name: string): void => {
  if (!names.includes(name)) names.push(name);
};

const checkIdentRef = (
  tokens: readonly ProgramToken[],
  idx: number,
  aliases: ReadonlySet<string>,
  schemas: ReadonlySet<string>,
  f: FileScan,
): void => {
  const tok = tokens[idx]!;
  const [prev, next, member] = [tokens[idx - 1], tokens[idx + 1], tokens[idx + 2]];
  if (next?.kind === 'symbol' && next.value === '.' && member?.kind === 'identifier') {
    if (aliases.has(tok.value)) {
      note(f.usedAliases, tok.value);
      note(f.qualRefs, `${tok.value}.${member.value}`);
    }
    return;
  }
  const isLhs = next?.kind === 'symbol' && (next.value === '=' || next.value === ':');
  const isVal = prev && VALUE_PREV.has(prev.value) && !isLhs && !DECL_KW.has(prev.value);
  if (aliases.has(tok.value) && isVal) note(f.usedAliases, tok.value);
  if (prev?.kind === 'symbol' && prev.value === ':' && schemas.has(tok.value))
    note(f.localRefs, tok.value);
};

const collectRefs = (tokens: readonly ProgramToken[], f: FileScan): void => {
  const aliases = new Set(f.imports.map((i) => i.alias));
  const schemas = new Set(f.schemas.map((s) => s.name));
  for (let idx = 0; idx < tokens.length; idx += 1) {
    if (tokens[idx]!.kind === 'identifier') checkIdentRef(tokens, idx, aliases, schemas, f);
  }
};

const scanModularityTokens = (
  input: ModularityFileInput,
): { readonly tokens: readonly ProgramToken[]; readonly facts: FileScan } => {
  const file = normalizeWorkspacePath(input.path);
  const tokens = lexProgramSource(input.source).tokens.filter((tok) => tok.kind !== 'eof');
  const hdr = unitHeader(tokens);
  const f: FileScan = {
    file,
    unitKind: hdr.unitKind,
    unitId: hdr.unitId,
    imports: [],
    schemas: [],
    blocks: [],
    usedAliases: [],
    qualRefs: [],
    localRefs: [],
    freeVolumes: [],
  };
  scanRange(tokens, hdr.bodyStart, hdr.bodyEnd, f);
  return { tokens, facts: f };
};

/** Summarizes inline schemas and canonical block hashes for one source file using the program lexer. */
export const summarizeSourceModularity = (source: string) => {
  const { facts } = scanModularityTokens({ path: '', source });
  return Object.freeze({
    inlineSchema: facts.schemas.some((s) => s.inline),
    blocks: Object.freeze(facts.blocks.map((b) => b.hash)),
  });
};

export const analyzeModularityFile = (input: ModularityFileInput): FileFacts => {
  const { tokens, facts } = scanModularityTokens(input);
  collectRefs(tokens, facts);
  if (facts.unitKind === 'module' && input.source.includes('volume'))
    facts.freeVolumes = parseHooksSource(input.source, facts.file, { allowHostStatements: true })
      .unit.volumes.filter((v) => v.parent?.kind !== 'room' && v.parent?.kind !== 'floor')
      .map(({ id, span }) => ({ id, span }));
  return facts;
};
