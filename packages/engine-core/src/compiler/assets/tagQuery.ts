import { compareText, damerauLevenshtein, fnv1a32 } from '@ashfox/internal-contracts';
import type { AssetProfile } from './contract';

export interface TagQuery {
  readonly all?: readonly string[];
  readonly any?: readonly string[];
  readonly none?: readonly string[];
}
export interface AssetCandidate {
  readonly profile: AssetProfile;
  readonly weight: number;
}
export type AssetPick =
  | { readonly ok: true; readonly asset: AssetProfile }
  | {
      readonly ok: false;
      readonly diagnostic: {
        readonly code: 'asset.no-match';
        readonly severity: 'warning' | 'error';
        readonly path: string;
        readonly message: string;
        readonly suggestions: readonly string[];
      };
    };

const matches = ({ all = [], any = [], none = [] }: TagQuery, tags: readonly string[]) => {
  const tagSet = new Set(tags);
  const has = (tag: string) => tagSet.has(tag);
  return all.every(has) && (!any.length || any.some(has)) && !none.some(has);
};

const closest = (query: TagQuery, pool: readonly AssetCandidate[]) => {
  const wanted = [...(query.all ?? []), ...(query.any ?? []), ...(query.none ?? [])];
  const tags = new Set(pool.flatMap(({ profile }) => profile.tags));
  const distance = (tag: string) =>
    wanted.reduce((best, name) => Math.min(best, damerauLevenshtein(name, tag)), Infinity);
  return [...tags]
    .map((tag) => ({ tag, d: distance(tag) }))
    .sort((a, b) => a.d - b.d || compareText(a.tag, b.tag))
    .slice(0, 3)
    .map(({ tag }) => tag);
};

/** Weighted rendezvous sampling by exponential race. Each score is pool independent. */
export const pickAsset = (
  query: TagQuery,
  pool: readonly AssetCandidate[],
  seed: number,
  siteId: string,
  required = false,
): AssetPick => {
  let best: AssetProfile | undefined;
  let score = Infinity;
  for (const { profile, weight } of pool) {
    if (!Number.isFinite(weight) || weight <= 0)
      throw new RangeError('Expected a positive finite asset weight.');
    if (!matches(query, profile.tags)) continue;
    const hash = fnv1a32(JSON.stringify([seed, siteId, profile.id])) >>> 0;
    const cost = Math.log(-Math.log((hash + 0.5) / 4294967296)) - Math.log(weight);
    if (cost < score || (cost === score && best && compareText(profile.id, best.id) < 0)) {
      best = profile;
      score = cost;
    }
  }
  if (best) return { ok: true, asset: best };
  const suggestions = closest(query, pool);
  return {
    ok: false,
    diagnostic: {
      code: 'asset.no-match',
      severity: required ? 'error' : 'warning',
      path: siteId,
      message: `No matching asset for ${siteId}. Closest tags: ${suggestions.join(', ') || 'none'}.`,
      suggestions,
    },
  };
};
