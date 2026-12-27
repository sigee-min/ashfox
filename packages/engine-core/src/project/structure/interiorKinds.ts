export const hangingEmissions = { lantern: 'lantern', soul: 'soul_lantern' } as const;
export const interiorKinds = {
  emission: [hangingEmissions.lantern, 'torch', 'hearth', hangingEmissions.soul, 'emissive_prop'],
  story: [
    'tavern_meal',
    'scholar_study',
    'modern_workspace',
    'scifi_diagnostics',
    'hearth_prep',
    'alchemy_brew',
  ],
} as const;

export type LightEmission = (typeof interiorKinds.emission)[number];
