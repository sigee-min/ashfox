import { searchTerms } from '../../../../library/sdk/language/search';
import type { ProgramToken } from '../program/syntax/lex';
import type { VirtualModuleDescription, VirtualModuleExport } from './contract';
import { readRecordModule } from './records';
import { listVirtualModuleAnalyses } from './resolve';

export type Synonyms = ReadonlyMap<string, readonly string[]>;
const readSynonyms = (path: string, source: string): Synonyms => {
  const { typedDesigns } = readRecordModule(path, source);
  const terms = new Map<string, readonly string[]>();
  for (const design of typedDesigns.values()) {
    if (design.schema !== searchTerms.id) continue;
    for (const [id, ...related] of design.value.groups) {
      if (!id || !related.length || terms.has(id))
        throw new Error('Expected unique search term with synonyms');
      terms.set(id, related);
    }
  }
  return terms;
};

const DSL_STOP_WORDS: ReadonlySet<string> = new Set(
  'ashfox module import as export params true false none from to at key track field check use bind for resource if else in out let var palette enum string int float bool second unit pixel'.split(
    ' ',
  ),
);

interface ExtractedComments {
  readonly leading: string;
  readonly inline: string;
}

interface IndexedExport {
  readonly name: string;
  readonly normalizedName: string;
  readonly tokens: ReadonlySet<string>;
  readonly variants: ReadonlySet<string>;
}

export interface IndexedFieldBucket {
  readonly tokens: ReadonlySet<string>;
  readonly variants: ReadonlySet<string>;
  readonly exactWeight: number;
  readonly stemWeight: number;
}

/** Pre-tokenized search index entry for a single virtual standard-library module. */
export interface IndexedModule {
  readonly synonyms: Synonyms | undefined;
  readonly desc: VirtualModuleDescription;
  readonly namespace: string;
  readonly fieldBuckets: readonly IndexedFieldBucket[];
  readonly allDirectTokens: ReadonlySet<string>;
  readonly allVariants: ReadonlySet<string>;
  readonly indexedExports: readonly IndexedExport[];
}

const pushWordParts = (word: string, out: string[]): void => {
  const split = word
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .split(/[_\s]+/u);
  for (const part of split) {
    const lower = part.toLowerCase();
    if (lower) out.push(lower);
  }
};

const pushChunkTokens = (chunk: string, out: string[]): void => {
  if (!chunk.includes('-')) {
    pushWordParts(chunk, out);
    return;
  }
  const joined = chunk.replace(/-/gu, '').toLowerCase();
  if (joined.length >= 2) out.push(joined);
  for (const sub of chunk.split('-')) {
    if (sub) pushWordParts(sub, out);
  }
};

/** Splits identifiers, camelCase, snake_case, and kebab-case strings into lowercase search tokens. */
export const tokenizeText = (text: string): readonly string[] => {
  const out: string[] = [];
  for (const chunk of text.split(/[^a-zA-Z0-9_-]+/u)) {
    if (chunk) pushChunkTokens(chunk, out);
  }
  return out;
};

/** Generates simple inflection/stem variants for a normalized token. */
export const tokenVariants = (token: string): readonly string[] => {
  const variants = new Set<string>([token]);
  if (token.length <= 3) return [...variants];
  if (
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is')
  ) {
    variants.add(token.slice(0, -1));
  }
  if (token.endsWith('ies') && token.length > 4) {
    variants.add(`${token.slice(0, -3)}y`);
  }
  if (/(?:ches|shes|xes|zes)$/u.test(token) && token.length > 4) {
    variants.add(token.slice(0, -2));
  }
  if (token.endsWith('ing') && token.length > 5) variants.add(token.slice(0, -3));
  if (token.endsWith('ed') && token.length > 4) variants.add(token.slice(0, -2));
  return [...variants];
};

/** Expands a token iterable into the union of all token stem variants. */
const expandTokenSet = (tokens: Iterable<string>): ReadonlySet<string> => {
  const out = new Set<string>();
  for (const token of tokens) {
    for (const variant of tokenVariants(token)) out.add(variant);
  }
  return out;
};

const skipStringLiteral = (source: string, start: number): number => {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === '\n' || ch === '\r') return i + 1;
    i += 1;
  }
  return source.length;
};

const readLineComment = (source: string, start: number) => {
  const nl = source.indexOf('\n', start + 2);
  const next = nl === -1 ? source.length : nl + 1;
  const text = source.slice(start + 2, nl === -1 ? source.length : nl).trim();
  return { text, next };
};

const readBlockComment = (source: string, start: number) => {
  const close = source.indexOf('*/', start + 2);
  const end = close === -1 ? source.length : close;
  const text = source
    .slice(start + 2, end)
    .replace(/^\s*\*\s?/gmu, ' ')
    .trim();
  return { text, next: close === -1 ? source.length : close + 2 };
};

const scanNextCommentToken = (
  source: string,
  index: number,
  firstExportOffset: number,
  leading: string[],
  inline: string[],
): number => {
  const ch = source[index]!;
  if (ch === '"') return skipStringLiteral(source, index);
  const nextCh = source[index + 1];
  if (ch === '/' && nextCh === '/') {
    const comment = readLineComment(source, index);
    (index < firstExportOffset ? leading : inline).push(comment.text);
    return comment.next;
  }
  if (ch === '/' && nextCh === '*') {
    const comment = readBlockComment(source, index);
    (index < firstExportOffset ? leading : inline).push(comment.text);
    return comment.next;
  }
  return index + 1;
};

const extractSourceComments = (source: string): ExtractedComments => {
  const exportMatch = /\bexport\b/u.exec(source);
  const firstExportOffset = exportMatch ? exportMatch.index : source.length;
  const leading: string[] = [];
  const inline: string[] = [];
  let i = 0;
  while (i < source.length) {
    i = scanNextCommentToken(source, i, firstExportOffset, leading, inline);
  }
  return { leading: leading.join(' '), inline: inline.join(' ') };
};

const collectBodyTokens = (
  tokens: readonly ProgramToken[],
  imports: readonly string[],
): ReadonlySet<string> => {
  const out = new Set<string>();
  for (const imp of imports) {
    for (const t of tokenizeText(imp)) out.add(t);
  }
  for (const tok of tokens) {
    if (tok.kind !== 'identifier' && tok.kind !== 'string') continue;
    for (const word of tokenizeText(tok.value)) {
      if (!DSL_STOP_WORDS.has(word)) out.add(word);
    }
  }
  return out;
};

const indexExport = (exp: VirtualModuleExport): IndexedExport => {
  const tokens = new Set(tokenizeText(exp.name));
  return {
    name: exp.name,
    normalizedName: exp.name.toLowerCase(),
    tokens,
    variants: expandTokenSet(tokens),
  };
};

const searchDescription = (
  desc: VirtualModuleDescription,
  synonyms: Synonyms | undefined,
): VirtualModuleDescription => {
  // Search exposes the dictionary keys as ranked parameters, in authored order.
  if (synonyms?.size) {
    const params = Array.from(synonyms, ([name, words]) =>
      Object.freeze({ name, type: 'string', defaultValue: JSON.stringify(words.join(' ')) }),
    );
    const exports = desc.exports.map((entry) =>
      entry.target === searchTerms.id
        ? Object.freeze({ kind: entry.kind, name: entry.name })
        : entry,
    );
    return {
      ...desc,
      exports: Object.freeze(exports),
      params: Object.freeze([...desc.params, ...params]),
    };
  }
  return desc;
};

const indexModule = (
  desc: VirtualModuleDescription,
  tokens: readonly ProgramToken[],
): IndexedModule => {
  const synonyms = desc.exports.some((item) => item.target === searchTerms.id)
    ? readSynonyms(desc.logicalPath, desc.source)
    : undefined;
  desc = searchDescription(desc, synonyms);
  const namespace = desc.specifier.slice(0, -desc.id.length - 1);
  const moduleTokens = new Set([...tokenizeText(desc.module), ...tokenizeText(desc.unitId)]);
  const domainTokens = new Set(tokenizeText(desc.domain));
  const categoryTokens = new Set(tokenizeText(desc.category));
  const kindTokens = new Set(desc.exports.flatMap((exp) => tokenizeText(exp.kind)));
  const paramTokens = new Set(desc.params.flatMap((p) => tokenizeText(p.name)));
  const comments = extractSourceComments(desc.source);
  const leadingCommentTokens = new Set(tokenizeText(comments.leading));
  const inlineCommentTokens = new Set(tokenizeText(comments.inline));
  const bodyTokens = collectBodyTokens(tokens, desc.imports);
  // Selection rules describe parameters of a sound bed. Rank their terms
  // once, even when multiple effects share the same environment.
  const indexedExports: IndexedExport[] = [];
  for (const entry of desc.exports) {
    const indexed = indexExport(entry);
    if (entry.target === 'ambience_rule') {
      for (const token of indexed.tokens) paramTokens.add(token);
    } else indexedExports.push(indexed);
  }
  const allDirectTokens = new Set<string>([
    ...moduleTokens,
    ...domainTokens,
    ...categoryTokens,
    ...kindTokens,
    ...paramTokens,
    ...leadingCommentTokens,
    ...inlineCommentTokens,
    ...bodyTokens,
    ...indexedExports.flatMap((exp) => [exp.normalizedName, ...exp.tokens]),
  ]);
  const bucketSpecs: readonly (readonly [ReadonlySet<string>, number, number])[] = [
    [moduleTokens, 28, 20],
    [categoryTokens, 22, 14],
    [domainTokens, 16, 10],
    [kindTokens, 14, 9],
    [paramTokens, 12, 8],
    [leadingCommentTokens, 12, 8],
    [inlineCommentTokens, 8, 5],
    [bodyTokens, 6, 4],
  ];
  const fieldBuckets: readonly IndexedFieldBucket[] = bucketSpecs.map(
    ([bucketTokens, exactWeight, stemWeight]) => ({
      tokens: bucketTokens,
      variants: expandTokenSet(bucketTokens),
      exactWeight,
      stemWeight,
    }),
  );
  return {
    desc,
    synonyms,
    namespace,
    fieldBuckets,
    allDirectTokens,
    allVariants: expandTokenSet(allDirectTokens),
    indexedExports,
  };
};

const moduleIndexCache = new WeakMap<VirtualModuleDescription, IndexedModule>();

/** Returns cached search indexes for every virtual library entry in `entries`. */
export const indexedModules = (entries: ReadonlyMap<string, string>): readonly IndexedModule[] =>
  listVirtualModuleAnalyses(entries).map((analysis) => {
    const desc = analysis.description;
    const cached = moduleIndexCache.get(desc);
    if (cached) return cached;
    const mod = indexModule(desc, analysis.tokens);
    moduleIndexCache.set(desc, mod);
    return mod;
  });
