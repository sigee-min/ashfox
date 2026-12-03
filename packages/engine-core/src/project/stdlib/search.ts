import { compareText } from '@ashfox/internal-contracts';
import { lexProgramSource, type ProgramToken } from '../program/syntax/lex';
import type {
  VirtualLibrarySearchMatch,
  VirtualLibrarySearchOptions,
  VirtualModuleDescription,
  VirtualModuleExport,
} from './contract';
import { describeVirtualModule, listVirtualLibraries } from './resolve';

const DSL_STOP_WORDS: ReadonlySet<string> = new Set(
  'ashfox module import as export params true false none from to at key track field check use bind for implements if else in out let var palette enum string int float bool second unit pixel'.split(
    ' ',
  ),
);

const SYNONYM_MAP: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    audio: ['sound', 'sfx', 'voice'],
    sfx: ['sound', 'voice'],
    sound: ['sfx', 'audio', 'voice'],
    fx: ['vfx'],
    vfx: ['fx', 'particle', 'emitter'],
    particle: ['vfx', 'emitter'],
    hud: ['ui'],
    ui: ['hud', 'panel', 'marker', 'bar'],
    gun: ['firearm', 'gunshot', 'weapon'],
    rifle: ['firearm', 'gunshot', 'weapon'],
    pistol: ['firearm', 'gunshot', 'weapon'],
    fps: ['firearm', 'muzzle', 'crosshair', 'gunshot', 'reload'],
    sword: ['blade', 'weapon', 'slash', 'melee'],
    axe: ['blade', 'weapon', 'melee'],
    bow: ['archery', 'arrow', 'crossbow'],
    archery: ['bow', 'arrow', 'crossbow'],
    arrow: ['bow', 'archery', 'bolt'],
    crossbow: ['bow', 'archery', 'bolt'],
    magic: ['arcane', 'spell', 'caster'],
    spell: ['magic', 'arcane', 'caster'],
    heal: ['medical', 'medkit', 'potion', 'vital'],
    health: ['medical', 'medkit', 'potion', 'vital'],
    cozy: ['storybook', 'pastel', 'chibi', 'cute', 'hearth', 'tavern'],
    rpg: ['quest', 'npc', 'potion', 'loot', 'medieval'],
    scary: ['horror', 'stinger', 'zombie', 'infected'],
    futuristic: ['scifi', 'plasma', 'energy', 'mech', 'drone'],
    cyber: ['scifi', 'plasma', 'mech', 'drone'],
    forest: ['foliage', 'woodland', 'nature', 'tree'],
    woods: ['foliage', 'woodland', 'nature', 'tree'],
    treasure: ['loot', 'chest', 'currency', 'gold'],
    shop: ['vendor', 'merchant', 'town'],
    hook: ['schema', 'anchor', 'volume'],
  }),
);

const KIND_FILTER_ALIASES: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    rig: ['rig contract', 'skeleton'],
    hook: ['schema'],
    surface: ['surface', 'surface contract'],
    socket: ['socket contract'],
    sfx: ['voice', 'seq'],
    audio: ['voice', 'seq'],
    sound: ['voice', 'seq'],
    fx: ['element', 'emitter', 'recipe'],
    vfx: ['element', 'emitter', 'recipe'],
  }),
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

interface IndexedModule {
  readonly desc: VirtualModuleDescription;
  readonly namespace: string;
  readonly moduleTokens: ReadonlySet<string>;
  readonly moduleVariants: ReadonlySet<string>;
  readonly domainTokens: ReadonlySet<string>;
  readonly categoryTokens: ReadonlySet<string>;
  readonly kindTokens: ReadonlySet<string>;
  readonly paramTokens: ReadonlySet<string>;
  readonly leadingCommentTokens: ReadonlySet<string>;
  readonly inlineCommentTokens: ReadonlySet<string>;
  readonly bodyTokens: ReadonlySet<string>;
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

const tokenizeText = (text: string): readonly string[] => {
  const out: string[] = [];
  for (const chunk of text.split(/[^a-zA-Z0-9_-]+/u)) {
    if (chunk) pushChunkTokens(chunk, out);
  }
  return out;
};

const tokenVariants = (token: string): readonly string[] => {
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

const indexModule = (desc: VirtualModuleDescription): IndexedModule => {
  const namespace = desc.specifier.split('/')[0] ?? 'std';
  const moduleTokens = new Set([...tokenizeText(desc.module), ...tokenizeText(desc.unitId)]);
  const domainTokens = new Set(tokenizeText(desc.domain));
  const categoryTokens = new Set(tokenizeText(desc.category));
  const kindTokens = new Set(desc.exports.flatMap((exp) => tokenizeText(exp.kind)));
  const paramTokens = new Set(desc.params.flatMap((p) => tokenizeText(p.name)));
  const comments = extractSourceComments(desc.source);
  const leadingCommentTokens = new Set(tokenizeText(comments.leading));
  const inlineCommentTokens = new Set(tokenizeText(comments.inline));
  const lexed = lexProgramSource(desc.source).tokens;
  const bodyTokens = collectBodyTokens(lexed, desc.imports);
  const indexedExports = desc.exports.map(indexExport);
  const allDirectTokens = new Set<string>([
    ...moduleTokens,
    ...domainTokens,
    ...categoryTokens,
    ...kindTokens,
    ...paramTokens,
    ...leadingCommentTokens,
    ...inlineCommentTokens,
    ...bodyTokens,
    ...indexedExports.flatMap((exp) => [...exp.tokens]),
  ]);
  return {
    desc,
    namespace,
    moduleTokens,
    moduleVariants: expandTokenSet(moduleTokens),
    domainTokens,
    categoryTokens,
    kindTokens,
    paramTokens,
    leadingCommentTokens,
    inlineCommentTokens,
    bodyTokens,
    allDirectTokens,
    allVariants: expandTokenSet(allDirectTokens),
    indexedExports,
  };
};

const normalizeFilter = (value: string | undefined): string | undefined => {
  const cleaned = value?.trim().toLowerCase().replace(/[_-]+/gu, ' ').replace(/\s+/gu, ' ');
  return cleaned || undefined;
};

const singularizeFilter = (value: string): string =>
  value.length > 3 && value.endsWith('s') && !value.endsWith('ss') ? value.slice(0, -1) : value;

const matchesKindFilter = (desc: VirtualModuleDescription, rawKind: string): boolean => {
  const normalized = normalizeFilter(rawKind);
  if (!normalized) return true;
  const kind = singularizeFilter(normalized);
  if (desc.domain.toLowerCase() === kind || desc.category.toLowerCase() === kind) return true;
  const aliases = KIND_FILTER_ALIASES.get(kind) ?? [];
  return desc.exports.some((exp) => {
    const expKind = exp.kind.toLowerCase();
    return expKind === kind || expKind.split(' ')[0] === kind || aliases.includes(expKind);
  });
};

const passesFilters = (mod: IndexedModule, options?: VirtualLibrarySearchOptions): boolean => {
  const ns = normalizeFilter(options?.namespace);
  if (ns && mod.namespace.toLowerCase() !== ns) return false;
  const domain = normalizeFilter(options?.domain);
  if (domain && mod.desc.domain.toLowerCase() !== domain) return false;
  if (options?.kind && !matchesKindFilter(mod.desc, options.kind)) return false;
  return true;
};

const hasAny = (variants: readonly string[], set: ReadonlySet<string>): boolean =>
  variants.some((v) => set.has(v));

const scoreExportMatch = (
  mod: IndexedModule,
  qToken: string,
  qVariants: readonly string[],
  matchedExports: Set<string>,
): number => {
  let best = 0;
  let extra = 0;
  for (const exp of mod.indexedExports) {
    let pts = 0;
    if (exp.normalizedName === qToken) pts = 40;
    else if (exp.tokens.has(qToken)) pts = 22;
    else if (hasAny(qVariants, exp.variants)) pts = 14;
    if (pts === 0) continue;
    matchedExports.add(exp.name);
    if (pts > best) best = pts;
    else extra = Math.min(3, extra + 1);
  }
  return best + extra;
};

const scoreFieldToken = (
  qToken: string,
  qVariants: readonly string[],
  direct: ReadonlySet<string>,
  variants: ReadonlySet<string>,
  exactWeight: number,
  stemWeight: number,
): number => {
  if (direct.has(qToken)) return exactWeight;
  return hasAny(qVariants, variants) ? stemWeight : 0;
};

const fieldBuckets = (
  mod: IndexedModule,
): readonly (readonly [ReadonlySet<string>, number, number])[] => [
  [mod.moduleTokens, 28, 20],
  [mod.categoryTokens, 22, 14],
  [mod.domainTokens, 16, 10],
  [mod.kindTokens, 14, 9],
  [mod.paramTokens, 12, 8],
  [mod.leadingCommentTokens, 12, 8],
  [mod.inlineCommentTokens, 8, 5],
  [mod.bodyTokens, 6, 4],
];

const scoreModuleToken = (
  mod: IndexedModule,
  qToken: string,
  matchedExports: Set<string>,
  matchedKeywords: Set<string>,
): { readonly score: number; readonly matched: boolean } => {
  const qVariants = tokenVariants(qToken);
  let directTotal = scoreExportMatch(mod, qToken, qVariants, matchedExports);
  for (const [tokens, exactWeight, stemWeight] of fieldBuckets(mod)) {
    directTotal += scoreFieldToken(
      qToken,
      qVariants,
      tokens,
      expandTokenSet(tokens),
      exactWeight,
      stemWeight,
    );
  }
  if (directTotal > 0) {
    matchedKeywords.add(qToken);
    return { score: directTotal, matched: true };
  }
  const synScore = scoreSynonymMatch(mod, qVariants, matchedKeywords);
  return { score: synScore, matched: synScore > 0 };
};

const scoreSynonymMatch = (
  mod: IndexedModule,
  qVariants: readonly string[],
  matchedKeywords: Set<string>,
): number => {
  for (const variant of qVariants) {
    const syns = SYNONYM_MAP.get(variant) ?? [];
    for (const syn of syns) {
      if (mod.allDirectTokens.has(syn) || mod.allVariants.has(syn)) {
        matchedKeywords.add(syn);
        return 5;
      }
    }
  }
  return 0;
};

const phraseBonus = (mod: IndexedModule, normQuery: string): number => {
  const { specifier, id, module: modName, unitId } = mod.desc;
  if (specifier === normQuery || id === normQuery) return 120;
  if (modName === normQuery || unitId.toLowerCase() === normQuery) return 80;
  if (normQuery.length >= 3 && id.includes(normQuery)) return 30;
  return 0;
};

const scoreModule = (
  mod: IndexedModule,
  normQuery: string,
  queryTokens: readonly string[],
): VirtualLibrarySearchMatch | null => {
  const matchedExports = new Set<string>();
  const matchedKeywords = new Set<string>();
  let total = phraseBonus(mod, normQuery);
  let matchedCount = 0;
  for (const qToken of queryTokens) {
    const res = scoreModuleToken(mod, qToken, matchedExports, matchedKeywords);
    total += res.score;
    if (res.matched) matchedCount += 1;
  }
  if (total === 0) return null;
  total += matchedCount * 15;
  if (queryTokens.length > 1 && matchedCount === queryTokens.length) total += 25;
  return Object.freeze({
    specifier: mod.desc.specifier,
    id: mod.desc.id,
    logicalPath: mod.desc.logicalPath,
    namespace: mod.namespace,
    domain: mod.desc.domain,
    category: mod.desc.category,
    module: mod.desc.module,
    unitId: mod.desc.unitId,
    score: total,
    exports: mod.desc.exports,
    params: mod.desc.params,
    matchedExports: Object.freeze([...matchedExports].sort(compareText)),
    matchedKeywords: Object.freeze([...matchedKeywords].sort(compareText)),
  });
};

const applyLimit = (
  matches: readonly VirtualLibrarySearchMatch[],
  limit: number | undefined,
): readonly VirtualLibrarySearchMatch[] => {
  if (limit === undefined) return Object.freeze(matches);
  const bounded = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  return Object.freeze(matches.slice(0, bounded));
};

const moduleIndexCache = new Map<
  string,
  { readonly source: string; readonly mod: IndexedModule }
>();

const indexedModules = (entries: ReadonlyMap<string, string>): readonly IndexedModule[] =>
  listVirtualLibraries(entries).map((desc) => {
    const source = entries.get(desc.specifier) ?? '';
    const cached = moduleIndexCache.get(desc.specifier);
    if (cached?.source === source) return cached.mod; // reuse while the source is unchanged
    const mod = indexModule(describeVirtualModule(desc.specifier, source));
    moduleIndexCache.set(desc.specifier, { source, mod });
    return mod;
  });

/** Deterministically searches virtual library modules across path, domain, exports, params, and comments. */
export const searchVirtualLibraries = (
  entries: ReadonlyMap<string, string>,
  query: string,
  options?: VirtualLibrarySearchOptions,
): readonly VirtualLibrarySearchMatch[] => {
  const normQuery = query.trim().toLowerCase();
  const queryTokens = [...new Set(tokenizeText(normQuery))];
  if (!normQuery || queryTokens.length === 0) return Object.freeze([]);
  if (options?.limit !== undefined && options.limit <= 0) return Object.freeze([]);

  const matches: VirtualLibrarySearchMatch[] = [];
  for (const indexed of indexedModules(entries)) {
    if (!passesFilters(indexed, options)) continue;
    const scored = scoreModule(indexed, normQuery, queryTokens);
    if (scored) matches.push(scored);
  }
  matches.sort((a, b) => b.score - a.score || compareText(a.specifier, b.specifier));
  return applyLimit(matches, options?.limit);
};
