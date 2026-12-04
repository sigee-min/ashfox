/**
 * Part-role vocabulary for creature craft checks. One authority: a part name is
 * split into word tokens (snake_case, path segments, camelCase, trailing
 * digits stripped), compound tokens are split into two known words
 * ("spearhead" -> spear + head), and roles match whole words only. Substrings
 * never match, so "armor" is not "arm" and "finger" is not "fin".
 */

const APPROPRIATE_WEDGE = [
  'weapon',
  'blade',
  'sword',
  'axe',
  'dagger',
  'spear',
  'staff',
  'armor',
  'armour',
  'plate',
  'pauldron',
  'shoulder_pad',
  'helmet',
  'visor',
  'shield',
  'horn',
  'antler',
  'spike',
  'fang',
  'tusk',
  'claw',
  'talon',
  'crest',
  'mohawk',
  'roof',
  'fin',
  'ridge',
  'beak',
  'keel',
  'spur',
] as const;

const FORBIDDEN_WEDGE = [
  'head',
  'skull',
  'muzzle',
  'snout',
  'jaw',
  'chin',
  'face',
  'cheek',
  'torso',
  'chest',
  'breast',
  'belly',
  'ruff',
  'abdomen',
  'pelvis',
  'haunch',
  'foot',
  'feet',
  'boot',
  'shoe',
  'toe',
  'paw',
  'hoof',
  'leg',
  'thigh',
  'shin',
  'calf',
  'arm',
  'hand',
] as const;

const FURRY_TAIL_BODY = ['tail', 'body', 'torso', 'chest', 'haunch', 'pelvis', 'ruff', 'mane'];

const CYLINDER_SAFE = [
  'buckle',
  'belt',
  'collar',
  'button',
  'gem',
  'stud',
  'orb',
  'barrel',
  'bottle',
  'pillar',
  'column',
  'wheel',
  'staff',
  'pole',
  'handle',
  'hilt',
  'guard',
  'boss',
  'leg',
  'thigh',
  'shin',
  'arm',
];

/** Modifier words that only exist so compounds like "forearm" or "hindleg" split. */
const MODIFIERS = [
  'fore',
  'upper',
  'lower',
  'front',
  'back',
  'hind',
  'left',
  'right',
  'shoulder',
  'pad',
  'point',
  'tip',
  'war',
];

const VOCAB: ReadonlySet<string> = new Set(
  [
    ...APPROPRIATE_WEDGE,
    ...FORBIDDEN_WEDGE,
    ...FURRY_TAIL_BODY,
    ...CYLINDER_SAFE,
    ...MODIFIERS,
  ].flatMap((w) => w.split('_')),
);

const lemma = (token: string): string | null => {
  if (VOCAB.has(token)) return token;
  for (const suffix of ['s', 'es', 'ed']) {
    const stem = token.slice(0, -suffix.length);
    if (token.endsWith(suffix) && stem.length > 1 && VOCAB.has(stem)) return stem;
  }
  return null;
};

const tokenWords = (token: string): readonly string[] => {
  const whole = lemma(token);
  if (whole) return [whole];
  for (let i = 2; i <= token.length - 2; i += 1) {
    const head = lemma(token.slice(0, i));
    const tail = head ? lemma(token.slice(i)) : null;
    if (head && tail) return [head, tail];
  }
  return [];
};

/** Known role words of a part name, in order, with unknown tokens dropped. */
export const partNameWords = (name: string): readonly string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.replace(/\d+$/, ''))
    .filter((t) => t.length > 0)
    .flatMap(tokenWords);

const hasRole = (name: string, roles: readonly string[]): boolean => {
  const words = partNameWords(name);
  const set = new Set(roles);
  return words.some((w, i) => set.has(w) || (i > 0 && set.has(`${words[i - 1]}_${w}`)));
};

/** Edged or armored role: a wedge is the right primitive. Wins over anatomy words. */
export const isAppropriateWedgeName = (name: string): boolean => hasRole(name, APPROPRIATE_WEDGE);
/** Soft anatomy role: a wedge here reads as a faceted blob. */
export const isForbiddenWedgeName = (name: string): boolean => hasRole(name, FORBIDDEN_WEDGE);
export const isFurryTailBodyName = (name: string): boolean => hasRole(name, FURRY_TAIL_BODY);
export const isCylinderSafeName = (name: string): boolean => hasRole(name, CYLINDER_SAFE);
