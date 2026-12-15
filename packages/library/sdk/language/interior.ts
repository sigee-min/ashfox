export const hangingEmissions = { lantern: 'lantern', soul: 'soul_lantern' } as const;
export const alcoveForms = { firebox: 'fireplace', votive: 'shrine' } as const;
export const interiorKinds = {
  emission: [hangingEmissions.lantern, 'torch', 'hearth', hangingEmissions.soul, 'emissive_prop'],
  alcove: [
    alcoveForms.firebox,
    'altar',
    'display',
    'bunk',
    'cryo_pod',
    alcoveForms.votive,
    'tokonoma',
  ],
  railing: ['none', 'timber', 'iron', 'glass', 'shoji', 'cable'],
  truss: ['a_frame', 'king_post', 'steel_web'],
  partition: ['colonnade', 'sliding_shoji', 'fusuma', 'glass_wall', 'booth', 'screen'],
  drapery: [
    'curtains',
    'noren',
    'trailing_vine',
    'tapestry',
    'banner',
    'chains',
    'cables',
    'pipes',
  ],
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
