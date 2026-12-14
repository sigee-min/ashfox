import { compareText, damerauLevenshtein, fnv1a32 } from '@ashfox/internal-contracts';
import type { AssetProfile } from './contract';

import type { TagQuery } from '../../project/program/syntax/tagQuery';
export type { TagQuery } from '../../project/program/syntax/tagQuery';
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

// Reserve full matrices (including the boundary row and column) before scoring.
// The cutoff can save work without making exhaustion depend on candidate order.
const MAX_TAG_DISTANCE_CELLS = 1_000_000;

const normalize = ({ all = [], any = [], none = [] }: TagQuery) => {
  // Charge every supplied term, even when repeated, without flattening the query.
  let rows = 0;
  const clause = (names: readonly string[]) => {
    const distinct = new Set<string>();
    for (const name of names) {
      rows += name.length + 1;
      distinct.add(name);
    }
    return distinct;
  };
  const required = clause(all);
  const alternatives = clause(any);
  const excluded = clause(none);
  return { rows, required, alternatives, excluded };
};

const matches = (
  { required, alternatives, excluded }: ReturnType<typeof normalize>,
  tags: readonly string[],
) => {
  if (required.size > tags.length) return false;
  const present = new Set(tags);
  for (const tag of required) if (!present.has(tag)) return false;
  for (const tag of excluded) if (present.has(tag)) return false;
  for (const tag of alternatives) if (present.has(tag)) return true;
  return !alternatives.size;
};

export const tagMatcher = (query: TagQuery) => {
  const clauses = normalize(query);
  return (tags: readonly string[]) => matches(clauses, tags);
};

const candidateTags = (pool: readonly AssetCandidate[], rows: number) => {
  let remaining = MAX_TAG_DISTANCE_CELLS;
  const tags = new Set<string>();
  for (const { profile } of pool) {
    for (const tag of profile.tags) {
      if (tags.has(tag)) continue;
      remaining -= rows * (tag.length + 1);
      if (remaining < 0) return null;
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

const closest = (query: ReturnType<typeof normalize>, pool: readonly AssetCandidate[]) => {
  const { rows, required, alternatives, excluded } = query;
  if (!rows || rows > MAX_TAG_DISTANCE_CELLS) return [];
  const candidates = candidateTags(pool, rows);
  if (!candidates?.size) return [];
  const wanted = [...required, ...alternatives, ...excluded];
  const top: { tag: string; distance: number }[] = [];
  for (const tag of candidates) {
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
  const normalized = normalize(query);
  const ids = new Set<string>();
  let best: AssetProfile | undefined;
  let score = Infinity;
  for (const { profile, weight } of pool) {
    if (!Number.isFinite(weight) || weight <= 0)
      throw new RangeError('Expected a positive finite asset weight.');
    if (ids.has(profile.id)) throw new RangeError(`Duplicate asset profile ID: ${profile.id}.`);
    ids.add(profile.id);
    if (!matches(normalized, profile.tags)) continue;
    const hash = fnv1a32(JSON.stringify([seed, siteId, profile.id])) >>> 0;
    const cost = Math.log(-Math.log((hash + 0.5) / 4294967296)) - Math.log(weight);
    if (cost < score || (cost === score && best && compareText(profile.id, best.id) < 0)) {
      best = profile;
      score = cost;
    }
  }
  if (best) return { ok: true, asset: best };
  const suggestions = closest(normalized, pool);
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
