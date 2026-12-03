import { label, put } from './common.js';

/**
 * `prompt` (bottomCenter): `{ key, text }` from `K.interact.focus`, null when none. On a
 * gamepad the key glyph is the pad button bound to `interact` in the game's `input.pad` (default X).
 */

const PAD_GLYPH = { 0: 'A', 1: 'B', 2: 'X', 3: 'Y', 4: 'LB', 5: 'RB', 6: 'LT', 7: 'RT' };

const padGlyph = (K) => {
  const pad = K.spec?.input?.pad ?? {};
  const i = Object.keys(pad).find((k) => pad[k] === 'interact');
  return PAD_GLYPH[i] ?? 'X';
};

export const model = (K) => {
  const f = K.interact?.focus;
  if (!f) return null;
  const pad = K.svc.input?.state?.device === 'gamepad';
  return { key: pad ? padGlyph(K) : (f.key ?? 'E'), text: label(K, f.label, f.label ?? '') };
};

export const actions = {};

export const widget = () => ({
  id: 'prompt',
  slot: 'bottomCenter',
  build(host, ui) {
    const chip = put(host, ui.kit.prompt());
    return { update: (m) => chip.update(m ?? null), dispose: () => chip.dispose() };
  },
});
