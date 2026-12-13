interface RolePbrRule {
  readonly tokens: readonly string[];
  readonly flat: boolean;
  readonly roughness: number;
  readonly metallic: number;
  readonly roughnessVariation: number;
  readonly normalStrength?: number;
  readonly autoMetallic?: boolean;
}

export const MATERIAL_ROLES: readonly RolePbrRule[] = [
  {
    tokens: ['metal', 'steel', 'iron', 'gold', 'silver', 'chrome', 'bronze', 'copper', 'brass'],
    flat: false,
    roughness: 0.26,
    metallic: 0.88,
    roughnessVariation: 0.1,
    normalStrength: 0.26,
    autoMetallic: true,
  },
  {
    tokens: [
      'eye',
      'eyes',
      'lens',
      'lenses',
      'gem',
      'gems',
      'crystal',
      'crystals',
      'orb',
      'orbs',
      'jewel',
      'jewels',
    ],
    flat: true,
    roughness: 0.18,
    metallic: 0.08,
    roughnessVariation: 0.02,
  },
  {
    tokens: [
      'leather',
      'boot',
      'shoe',
      'belt',
      'strap',
      'saddle',
      'pack',
      'bag',
      'quiver',
      'sheath',
      'glove',
      'gauntlet',
      'hoof',
      'paw',
      'nose',
    ],
    flat: false,
    roughness: 0.56,
    metallic: 0.04,
    roughnessVariation: 0.1,
    normalStrength: 0.24,
  },
  {
    tokens: ['skin', 'face', 'cheek', 'brow', 'jaw', 'muzzle', 'snout'],
    flat: false,
    roughness: 0.72,
    metallic: 0.0,
    roughnessVariation: 0.04,
    normalStrength: 0.05,
  },
  {
    tokens: [
      'fur',
      'coat',
      'pelt',
      'ruff',
      'mane',
      'tail',
      'pelvis',
      'spine',
      'chest',
      'torso',
      'flank',
      'thigh',
      'hock',
      'shin',
      'ear',
      'hair',
    ],
    flat: false,
    roughness: 0.88,
    metallic: 0.0,
    roughnessVariation: 0.08,
    normalStrength: 0.24,
  },
  {
    tokens: [
      'cloth',
      'fabric',
      'wool',
      'tunic',
      'cape',
      'cloak',
      'hood',
      'hat',
      'cap',
      'scarf',
      'arm',
      'leg',
      'sleeve',
      'cuff',
      'vest',
      'shirt',
      'skirt',
    ],
    flat: false,
    roughness: 0.84,
    metallic: 0.0,
    roughnessVariation: 0.07,
    normalStrength: 0.22,
  },
  {
    tokens: ['wood', 'plank', 'bark', 'haft', 'handle', 'stock', 'stone', 'brick', 'rock'],
    flat: false,
    roughness: 0.82,
    metallic: 0.0,
    roughnessVariation: 0.08,
    normalStrength: 0.26,
  },
];

/** Semantic tokens are maximal runs of Unicode letters and digits. */
export function materialTokens(text: string): ReadonlySet<string> {
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u));
}
