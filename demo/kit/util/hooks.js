import { finite } from './math.js';

/** Compiled model hook readers (capsule, cues, meta, anchors) moved from the siege util. */

export const EMPTY_HOOKS = Object.freeze({
  capsule: null,
  hitzones: [],
  cues: [],
  meta: {},
  anchors: {},
});

/** Asset template of `kind`/`id`, or null when the library lacks it. */
export const templateOf = (assets, kind, id) => {
  if (!assets?.template) return null;
  if (assets.has && !assets.has(kind, id)) return null;
  return assets.template(kind, id) || null;
};

/** Compiled hooks of model `id` (EMPTY_HOOKS when the template is missing). */
export const hooksOf = (assets, id) => templateOf(assets, 'models', id)?.hooks || EMPTY_HOOKS;

/** Reads a CombatStateMeta-style number from compiled hook meta (`aggro_range`, ...). */
export const metaNumber = (hooks, pattern, fallback) => {
  for (const props of Object.values(hooks?.meta || {})) {
    for (const [key, value] of Object.entries(props || {})) {
      if (pattern.test(key) && finite(Number(value))) return Number(value);
    }
  }
  return fallback;
};

/** First ProjectileMuzzle anchor props of a model, or null. */
export const muzzleOf = (hooks) => {
  for (const a of Object.values(hooks?.anchors || {})) {
    if (/ProjectileMuzzle/i.test(a?.schema || '')) return a.props || {};
  }
  return null;
};

/** Normalised HitboxArc cue for `clip`, falling back to the given numbers. */
export const cueOf = (hooks, clip, fallback) => {
  const cue = (hooks?.cues || []).find((c) => c?.clip === clip);
  const props = cue?.props || {};
  const reach = finite(cue?.reach) ? cue.reach : finite(props.reach) ? props.reach / 16 : null;
  return {
    clip,
    from: finite(cue?.from) ? cue.from : fallback.from,
    damage: finite(props.damage) ? props.damage : fallback.damage,
    arcDeg: finite(props.arc_deg) ? props.arc_deg : finite(props.arc) ? props.arc : fallback.arcDeg,
    knockback: finite(props.knockback) ? props.knockback : (fallback.knockback ?? 0.4),
    reach: reach ?? fallback.reach,
    compiled: Boolean(cue),
  };
};

/**
 * Clip length: the rig's duration, else the archetype `secs`, else the kit table
 * (`CLIP_SECS` in body/anim.js), else 1 s.
 */
export const clipSecs = (rig, name, secs = null, table = null) =>
  rig?.duration?.(name) || secs?.[name] || table?.[name] || 1;
