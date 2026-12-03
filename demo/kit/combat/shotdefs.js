import { any, bool, enumOf, list, map, num, obj, oneOf, opt, str, cand } from '../schema.js';

/**
 * Shot kinds schema (contract §6.2) and the swept segment-vs-capsule test of `'ray'` shots.
 *
 * `SHOTS.id = { mode: 'body'|'ray', tag, radius, speed, gravity: true|false|number, life,
 *   contact, fuse, density, damage, kind, knock, high,
 *   burst: { radius, damage, propDamage, impulse, falloff, factions, lift, vfx: cand|[cand],
 *            scale, sfx, gain, rate, minGap, smoke: { vfx, secs, scale }, shake, interest },
 *   status: { id, dur }, mesh: 'bomb'|null, trail: { vfx, loop }, impact: { vfx, sfx, ... } }`.
 * `tag` is the entity kind/tag (siege: `'bolt'`, `'bomb'`), defaulting to the shot id.
 */

const fxEntry = {
  vfx: opt(oneOf([cand(), list(cand())])),
  scale: opt(num()),
  sfx: opt(cand()),
  gain: opt(num()),
  rate: opt(num()),
  minGap: opt(num()),
  smoke: opt(obj({ vfx: cand(), secs: opt(num()), scale: opt(num()) })),
  interest: opt(any()),
};

export const SHOTS_SCHEMA = map(
  obj({
    mode: opt(enumOf(['body', 'ray'])),
    tag: opt(str()),
    radius: opt(num()),
    speed: opt(num()),
    gravity: opt(oneOf([bool(), num()])),
    life: opt(num()),
    contact: opt(bool()),
    fuse: opt(num()),
    density: opt(num()),
    damage: opt(num()),
    kind: opt(str()),
    knock: opt(num()),
    high: opt(bool()),
    burst: opt(
      obj({
        radius: opt(num()),
        damage: opt(num()),
        propDamage: opt(num()),
        impulse: opt(num()),
        falloff: opt(num()),
        factions: opt(list(str())),
        lift: opt(num()),
        shake: opt(bool()),
        ...fxEntry,
      }),
    ),
    status: opt(obj({ id: str(), dur: opt(num()) })),
    mesh: opt(oneOf([enumOf(['bomb']), any()])),
    trail: opt(obj({ vfx: cand(), loop: opt(bool()) })),
    impact: opt(obj(fxEntry)),
  }),
);

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * Closest approach between segment `a→b` and the vertical capsule axis from `base` up
 * `height`. Returns the segment parameter `s` in [0, 1] of the closest point when the
 * distance is at most `r`, else null.
 */
export const segCapsule = (a, b, base, height, r) => {
  const p = [base.x, base.y, base.z];
  const d1 = sub(b, a);
  const d2 = [0, Math.max(0, height), 0];
  const w = sub(a, p);
  const A = dot(d1, d1);
  const E = dot(d2, d2);
  const F = dot(d2, w);
  let s;
  let t;
  if (A <= 1e-12 && E <= 1e-12) {
    s = 0;
    t = 0;
  } else if (A <= 1e-12) {
    s = 0;
    t = clamp01(F / E);
  } else {
    const C = dot(d1, w);
    if (E <= 1e-12) {
      t = 0;
      s = clamp01(-C / A);
    } else {
      const B = dot(d1, d2);
      const den = A * E - B * B;
      s = den > 1e-12 ? clamp01((B * F - C * E) / den) : 0;
      t = (B * s + F) / E;
      if (t < 0) {
        t = 0;
        s = clamp01(-C / A);
      } else if (t > 1) {
        t = 1;
        s = clamp01((B - C) / A);
      }
    }
  }
  const c1 = [a[0] + d1[0] * s, a[1] + d1[1] * s, a[2] + d1[2] * s];
  const c2 = [p[0] + d2[0] * t, p[1] + d2[1] * t, p[2] + d2[2] * t];
  const d = Math.hypot(c1[0] - c2[0], c1[1] - c2[1], c1[2] - c2[2]);
  return d <= r ? s : null;
};
