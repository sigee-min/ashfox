/** Rotation order and dressing bindings. Each crop's role also identifies its plot in audits. */
export const WORLD_CROPS = [
  { role: 'grain', strategy: 'tiles', asset: 'crop_grain' },
  { role: 'greens', strategy: 'tiles', asset: 'crop_greens' },
  { role: 'orchard', strategy: 'trees', asset: 'orchard_tree' },
  { role: 'pasture', strategy: 'stock', assets: ['village_hay', 'village_trough', 'village_hay'] },
] as const;
