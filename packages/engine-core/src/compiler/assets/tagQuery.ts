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

// Reserve full matrices (including the boundary row and column) before scoring.
// The cutoff can save work without making exhaustion depend on candidate order.
const MAX_TAG_DISTANCE_CELLS = 1_000_000;

const candidateTags = (pool: readonly AssetCandidate[], rows: number) => {
  let remaining = MAX_TAG_DISTANCE_CELLS;
  const tags = new Set<string>();
  for (const { profile } of pool) {
    for (const tag of profile.tags) {
      if (tags.has(tag)) continue;
      remaining -= rows * (tag.length + 1);
      if (remaining < 0) return [];
      tags.add(tag);
    }
  }
  return tags;
};

const nearestDistance = (wanted: readonly string[], tag: string, cutoff: number) => {
  let best = Infinity;
  for (const name of wanted) {
    const limit = Math.min(cutoff, best - 1);
    if (Math.abs(name.length - tag.length) > limit) continue;
    const distance = damerauLevenshtein(name, tag, limit);
    if (distance <= limit) best = distance;
    if (best === 0) break;
  }
  return best;
};

const closest = (query: TagQuery, pool: readonly AssetCandidate[]) => {
  const wanted = [...(query.all ?? []), ...(query.any ?? []), ...(query.none ?? [])];
  const rows = wanted.reduce((total, name) => total + name.length + 1, 0);
  if (!rows || rows > MAX_TAG_DISTANCE_CELLS) return [];
  const top: { tag: string; distance: number }[] = [];
  for (const tag of candidateTags(pool, rows)) {
    const distance = nearestDistance(wanted, tag, top[2]?.distance ?? Infinity);
    if (!Number.isFinite(distance)) continue;
    const index = top.findIndex(
      (item) =>
        distance < item.distance || (distance === item.distance && compareText(tag, item.tag) < 0),
    );
    top.splice(index < 0 ? top.length : index, 0, { tag, distance });
    if (top.length > 3) top.pop();
  }
  return top.map(({ tag }) => tag);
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
