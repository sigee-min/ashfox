import { slots, facingTo } from './formation.js';
import { finite } from '../util/math.js';

/**
 * Posts (contract §6.4, §13.5): defensive stations built from layout point groups. A post is
 * `{ group, cap, formation, facing, allow, follow }`: `group` is a resolved layout group
 * (array of points, from `'layout.<name>'`), `cap` the number of companies it takes,
 * `allow` the unit kinds allowed (brain id, unit kind or tag), `follow: 'player'` a mobile
 * post around the player (the reserve). Pure helpers; the squads module owns the state.
 */

const DEFAULT_SPACING = 1.6;

const centroid = (pts) => {
  if (!pts?.length) return null;
  let x = 0;
  let z = 0;
  for (const p of pts) {
    x += p.x;
    z += p.z;
  }
  return { x: x / pts.length, z: z / pts.length };
};

/** Resolves a post's facing (a layout point name, a point, or degrees) to a yaw. */
export const facingOf = (K, post, origin) => {
  const f = post?.facing;
  if (finite(f)) return (f * Math.PI) / 180;
  let target = null;
  if (typeof f === 'string' && K?.L?.has?.(f)) target = K.L.get(f);
  else if (f && finite(f.x) && finite(f.z)) target = f;
  if (target && origin) return facingTo(origin, target);
  const first = post?.group?.[0];
  return finite(first?.yaw) ? first.yaw : 0;
};

/** Unit kinds a company counts as for `allow`: brain id, unit kind, archetype tags. */
export const kindsOf = (K, company) => {
  const unit = K?.T?.units?.[company?.unit];
  const out = new Set();
  if (unit?.brain?.id) out.add(unit.brain.id);
  if (unit?.kind) out.add(unit.kind);
  for (const t of unit?.tags || []) out.add(t);
  for (const t of company?.tags || []) out.add(t);
  return out;
};

/** True when `company` may stand on `post` (no `allow` list = anyone). */
export const allows = (K, post, company) => {
  if (!post?.allow?.length) return true;
  const kinds = kindsOf(K, company);
  return post.allow.some((a) => kinds.has(a));
};

/** Origin and facing of a post: its group centroid, or the player for follow posts. */
export const anchorOfPost = (K, post) => {
  if (post?.follow === 'player') {
    const p = K?.units?.player;
    if (p?.position) {
      const yaw = finite(p.yaw) ? p.yaw : 0;
      return { origin: { x: p.position.x, z: p.position.z }, yaw, behind: true };
    }
  }
  const origin = centroid(post?.group) ?? (K?.L?.has?.('muster') ? K.L.point('muster') : null);
  if (!origin) return { origin: { x: K?.focus?.x ?? 0, z: K?.focus?.z ?? 0 }, yaw: 0 };
  return { origin, yaw: facingOf(K, post, origin) };
};

/**
 * Slot positions for `n` members on `post`. Group posts hand out their group points in order
 * (slot i = point i); members beyond the points, and follow posts, use the formation.
 */
export const postSlots = (K, post, n, spacing = DEFAULT_SPACING) => {
  const { origin, yaw, behind } = anchorOfPost(K, post);
  const pts = post?.group ?? [];
  const out = [];
  for (let i = 0; i < Math.min(n, pts.length); i += 1) {
    const p = pts[i];
    out.push({ x: p.x, z: p.z, yaw: finite(post.facing) || post.facing ? yaw : (p.yaw ?? yaw) });
  }
  if (out.length >= n) return out;
  let base = origin;
  if (behind) {
    // Follow posts trail the player by two spacings.
    base = { x: origin.x + Math.sin(yaw) * spacing * 2, z: origin.z + Math.cos(yaw) * spacing * 2 };
  }
  const extra = slots(post?.formation ?? 'line', n, base, yaw, spacing).slice(out.length);
  return out.concat(extra);
};
