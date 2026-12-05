import { compareText } from '@ashfox/internal-contracts';
import { isStdLibraryLogicalPath, type DirectoryFile } from '@ashfox/engine-core';
import { digest } from '../shared/digest';
import { readCacheJson, writeCacheJson, type DiskCacheContext } from './diskCache';

interface Tok {
  readonly kind: 'identifier' | 'number' | 'string' | 'color' | 'symbol';
  readonly value: string;
}

interface FileModularitySummary {
  readonly inlineSchema: boolean;
  readonly blocks: readonly string[];
}

const UNIT_KINDS = new Set('module model sprite sound structure vfx hooks'.split(' '));
const HOOK_KINDS = new Set('anchor volume cue meta zone'.split(' '));
const NAMED_BLOCKS = new Set(
  'prefab voice seq timeline sequence material surface component stamp mask'.split(' '),
);
const CONTAINER_BLOCKS = new Set(
  'floor room facade bone motion rig skeleton surface component element emitter seq'.split(' '),
);
const TWO_CHAR_SYM = new Set(['==', '!=', '<=', '>=', '..', '->']);
const ONE_CHAR_SYM = '{}[](),;=:+-*/%<>.?';

const isIdentStart = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isIdentPart = (c: number): boolean => isIdentStart(c) || (c >= 48 && c <= 57);
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isHex = (c: number): boolean => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isSpace = (s: string, i: number): boolean => {
  const c = s.charCodeAt(i);
  return c < 128 ? codeIsAsciiSpace(c) : /\s/.test(s[i]!);
};
const codeIsAsciiSpace = (c: number): boolean => c === 32 || (c >= 9 && c <= 13);

const scanStringTok = (s: string, i: number, out: Tok[]): number => {
  let idx = i + 1;
  let value = '';
  while (idx < s.length) {
    const ch = s[idx]!;
    if (ch === '"') return (out.push({ kind: 'string', value }), idx + 1);
    if (ch === '\n' || ch === '\r') break;
    if (ch === '\\' && (s[idx + 1] === '"' || s[idx + 1] === '\\')) {
      value += s[idx + 1]!;
      idx += 2;
    } else if (ch === '\\') {
      idx += s[idx + 1] === undefined ? 1 : 2;
    } else {
      value += ch;
      idx += 1;
    }
  }
  out.push({ kind: 'string', value });
  return idx;
};

const skipDigits = (s: string, start: number): number => {
  let idx = start;
  while (idx < s.length && isDigit(s.charCodeAt(idx))) idx += 1;
  return idx;
};

const isUnitChar = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 37;

const scanNumberTok = (s: string, i: number, out: Tok[]): number => {
  let idx = skipDigits(s, s.charCodeAt(i) === 46 ? i + 1 : i);
  if (s.charCodeAt(i) !== 46 && s.charCodeAt(idx) === 46 && isDigit(s.charCodeAt(idx + 1))) {
    idx = skipDigits(s, idx + 1);
  }
  while (idx < s.length && isUnitChar(s.charCodeAt(idx))) idx += 1;
  out.push({ kind: 'number', value: s.slice(i, idx) });
  return idx;
};

const skipIdentTail = (s: string, start: number): number => {
  let idx = start;
  while (idx < s.length && isIdentPart(s.charCodeAt(idx))) idx += 1;
  return idx;
};

const readInterpSegment = (s: string, dollarIdx: number): number | null => {
  if (s[dollarIdx + 1] === '{') {
    let idx = dollarIdx + 2;
    if (isIdentStart(s.charCodeAt(idx))) idx = skipIdentTail(s, idx + 1);
    return s[idx] === '}' ? idx + 1 : idx;
  }
  if (isIdentStart(s.charCodeAt(dollarIdx + 1))) return skipIdentTail(s, dollarIdx + 2);
  return null;
};

const scanIdentTok = (s: string, i: number, out: Tok[]): number => {
  let idx = isIdentStart(s.charCodeAt(i)) ? i + 1 : i;
  while (idx < s.length) {
    idx = skipIdentTail(s, idx);
    if (s.charCodeAt(idx) !== 36) break;
    const next = readInterpSegment(s, idx);
    if (next === null) break;
    idx = next;
  }
  out.push({ kind: 'identifier', value: s.slice(i, idx) });
  return idx;
};

const scanSlashOrSym = (s: string, i: number, out: Tok[]): number => {
  if (s[i] === '/' && s[i + 1] === '/') {
    const nl = s.indexOf('\n', i + 2);
    return nl === -1 ? s.length : nl;
  }
  if (s[i] === '/' && s[i + 1] === '*') {
    const close = s.indexOf('*/', i + 2);
    return close === -1 ? s.length : close + 2;
  }
  const two = s.slice(i, i + 2);
  if (TWO_CHAR_SYM.has(two)) {
    out.push({ kind: 'symbol', value: two });
    return i + 2;
  }
  if (ONE_CHAR_SYM.includes(s[i]!)) out.push({ kind: 'symbol', value: s[i]! });
  return i + 1;
};

const scanTokenAt = (s: string, i: number, out: Tok[]): number => {
  const c = s.charCodeAt(i);
  if (c === 47) return scanSlashOrSym(s, i, out);
  if (c === 34) return scanStringTok(s, i, out);
  if (c === 35) {
    let end = i + 1;
    while (end < s.length && isHex(s.charCodeAt(end))) end += 1;
    out.push({ kind: 'color', value: '#' + s.slice(i + 1, end).toLowerCase() });
    return end;
  }
  if (isDigit(c) || (c === 46 && isDigit(s.charCodeAt(i + 1)))) return scanNumberTok(s, i, out);
  const next = s.charCodeAt(i + 1);
  if (isIdentStart(c) || (c === 36 && (isIdentStart(next) || next === 123))) {
    return scanIdentTok(s, i, out);
  }
  return scanSlashOrSym(s, i, out);
};

const lexFast = (s: string): readonly Tok[] => {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    if (isSpace(s, i)) {
      while (i < s.length && isSpace(s, i)) i += 1;
      continue;
    }
    i = scanTokenAt(s, i, out);
  }
  return out;
};

const isSym = (t: Tok | undefined, v: string): boolean => t?.kind === 'symbol' && t.value === v;

const matchBrace = (tokens: readonly Tok[], openIdx: number): number => {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (isSym(tokens[i], '{')) depth += 1;
    else if (isSym(tokens[i], '}') && --depth === 0) return i;
  }
  return tokens.length - 1;
};

const stmtEnd = (tokens: readonly Tok[], start: number, limit: number): number => {
  for (let i = start; i < limit; i += 1) {
    if (isSym(tokens[i], ';')) return i;
    if (isSym(tokens[i], '{')) return Math.min(limit - 1, matchBrace(tokens, i));
  }
  return Math.max(start, limit - 1);
};

const hashPalette = (body: readonly Tok[]): string => {
  const entries: string[] = [];
  let [cur, depth] = [[] as Tok[], 0];
  for (const tok of body) {
    if (tok.kind === 'symbol' && '{(['.includes(tok.value)) depth += 1;
    else if (tok.kind === 'symbol' && '})]'.includes(tok.value)) depth = Math.max(0, depth - 1);
    if (depth === 0 && isSym(tok, ';')) {
      if (cur.length > 0) entries.push(cur.map((t) => `${t.kind}:${t.value}`).join('|'));
      cur = [];
    } else cur.push(tok);
  }
  if (cur.length > 0) entries.push(cur.map((t) => `${t.kind}:${t.value}`).join('|'));
  return `sha256:${digest(`palette{${entries.sort(compareText).join(';')}}`)}`;
};

const hashBlock = (kind: string, slice: readonly Tok[]): string => {
  const ser = slice
    .map((t, idx) => (idx === 1 ? 'identifier:<ID>' : `${t.kind}:${t.value}`))
    .join('|');
  return `sha256:${digest(`${kind}:${ser}`)}`;
};

interface ScanResult {
  inlineSchema: boolean;
  readonly blocks: string[];
}

const scanTokensRange = (
  tokens: readonly Tok[],
  start: number,
  end: number,
  isModule: boolean,
  res: ScanResult,
): void => {
  let idx = start;
  while (idx < end) {
    const kwIdx =
      tokens[idx]?.kind === 'identifier' && tokens[idx]!.value === 'export' ? idx + 1 : idx;
    idx =
      tokens[kwIdx]?.kind === 'identifier'
        ? scanKeywordAt(tokens, kwIdx, end, isModule, res)
        : idx + 1;
  }
};

const scanNamedBlock = (
  tokens: readonly Tok[],
  kwIdx: number,
  end: number,
  val: string,
  isModule: boolean,
  res: ScanResult,
): number => {
  const blockEnd = stmtEnd(tokens, kwIdx, end);
  const slice = tokens.slice(kwIdx, blockEnd + 1);
  const isStampCall =
    val === 'stamp' && !slice.some((t) => t.kind === 'identifier' && t.value === 'pixels');
  if (!isStampCall && slice.length >= 10) res.blocks.push(hashBlock(val, slice));
  if (CONTAINER_BLOCKS.has(val)) {
    const open = slice.findIndex((t) => isSym(t, '{'));
    if (open >= 0) scanTokensRange(tokens, kwIdx + open + 1, blockEnd, isModule, res);
  }
  return blockEnd + 1;
};

const scanContainerBlock = (
  tokens: readonly Tok[],
  kwIdx: number,
  end: number,
  isModule: boolean,
  res: ScanResult,
): number => {
  const open = tokens.slice(kwIdx, end).findIndex((t) => isSym(t, '{'));
  if (open < 0) return kwIdx + 1;
  const close = Math.min(end - 1, matchBrace(tokens, kwIdx + open));
  scanTokensRange(tokens, kwIdx + open + 1, close, isModule, res);
  return close + 1;
};

const scanImportKeyword = (tokens: readonly Tok[], kwIdx: number): number => {
  const [p, asTok, alias] = [tokens[kwIdx + 1], tokens[kwIdx + 2], tokens[kwIdx + 3]];
  if (p?.kind === 'string' && asTok?.value === 'as' && alias?.kind === 'identifier') {
    return (tokens[kwIdx + 4]?.value === ';' ? kwIdx + 4 : kwIdx + 3) + 1;
  }
  return kwIdx + 1;
};

const scanKeywordAt = (
  tokens: readonly Tok[],
  kwIdx: number,
  end: number,
  isModule: boolean,
  res: ScanResult,
): number => {
  const val = tokens[kwIdx]!.value;
  if (val === 'import') return scanImportKeyword(tokens, kwIdx);
  if (val === 'schema' && tokens[kwIdx + 1]?.kind === 'identifier') {
    if (!isModule) res.inlineSchema = true;
    return stmtEnd(tokens, kwIdx, tokens.length) + 1;
  }
  if (val === 'palette' && isSym(tokens[kwIdx + 1], '{')) {
    const close = Math.min(end - 1, matchBrace(tokens, kwIdx + 1));
    const slice = tokens.slice(kwIdx, close + 1);
    if (slice.length >= 10) res.blocks.push(hashPalette(slice.slice(2, -1)));
    return close + 1;
  }
  if (tokens[kwIdx + 1]?.kind !== 'identifier') return kwIdx + 1;
  if (HOOK_KINDS.has(val) || NAMED_BLOCKS.has(val)) {
    return scanNamedBlock(tokens, kwIdx, end, val, isModule, res);
  }
  return CONTAINER_BLOCKS.has(val)
    ? scanContainerBlock(tokens, kwIdx, end, isModule, res)
    : kwIdx + 1;
};

const summarizeFileModularity = (source: string): FileModularitySummary => {
  const tokens = lexFast(source);
  const start = tokens[0]?.value === 'ashfox' && tokens[1]?.value === '1' ? 2 : 0;
  const [decl, name, brace] = [tokens[start], tokens[start + 1], tokens[start + 2]];
  const hasHeader =
    decl?.kind === 'identifier' &&
    UNIT_KINDS.has(decl.value) &&
    name?.kind === 'identifier' &&
    isSym(brace, '{');
  const isModule = hasHeader && decl!.value === 'module';
  const bodyStart = hasHeader ? start + 3 : start;
  const bodyEnd = hasHeader ? matchBrace(tokens, start + 2) : tokens.length;
  const res: ScanResult = { inlineSchema: false, blocks: [] };
  scanTokensRange(tokens, bodyStart, bodyEnd, isModule, res);
  return res;
};

const recordSeenBlocks = (
  filePath: string,
  blocks: readonly string[],
  seenBlocks: Map<string, string>,
): boolean => {
  const fileIsStd = isStdLibraryLogicalPath(filePath);
  for (const block of blocks) {
    const prev = seenBlocks.get(block);
    if (!prev) {
      seenBlocks.set(block, filePath);
      continue;
    }
    if (prev !== filePath && (!fileIsStd || !isStdLibraryLogicalPath(prev))) return true;
  }
  return false;
};

/**
 * Incremental workspace modularity check: caches per-file block signatures across edits and
 * invokes `fallbackCheck` whenever any inline schema or cross-file duplicate block is seen.
 */
export const checkModularityIncremental = (
  files: readonly DirectoryFile[],
  fileHashByPath: ReadonlyMap<string, string>,
  cache: DiskCacheContext,
  fallbackCheck: () => boolean,
): boolean => {
  if (!cache.enabled) return fallbackCheck();
  const indexKey = `mod-files-v2-${cache.fingerprint}`;
  const cached = readCacheJson<Record<string, FileModularitySummary>>(cache, indexKey) ?? {};
  const nextIndex: Record<string, FileModularitySummary> = {};
  const seenBlocks = new Map<string, string>();
  let dirty = false;
  let potentialError = false;
  for (const file of files) {
    const hash = fileHashByPath.get(file.path) ?? digest(file.source);
    const fileKey = digest(`${file.path}\u0000${hash}`);
    let summary = Object.hasOwn(cached, fileKey) ? cached[fileKey] : undefined;
    if (!summary) {
      summary = summarizeFileModularity(file.source);
      dirty = true;
    }
    nextIndex[fileKey] = summary;
    if (summary.inlineSchema) potentialError = true;
    if (recordSeenBlocks(file.path, summary.blocks, seenBlocks)) potentialError = true;
  }
  if (dirty || Object.keys(cached).length !== Object.keys(nextIndex).length) {
    writeCacheJson(cache, indexKey, nextIndex);
  }
  return potentialError ? fallbackCheck() : true;
};
