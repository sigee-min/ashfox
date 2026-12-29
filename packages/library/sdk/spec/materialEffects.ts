/** Ordered controls are the source tuple and packed keyframe ABI. RGB is linear sRGB. */
const effectRgb = {
  red: [0, 1, 0, 'linear'],
  green: [0, 1, 0, 'linear'],
  blue: [0, 1, 0, 'linear'],
} as const;

export const MATERIAL_EFFECTS = {
  dissolve: {
    threshold: [0, 1, 0, 'ratio'],
    edge_width: [0, 1, 0, 'ratio'],
    ...effectRgb,
    mask: [0, 2, 0, '0 noise, 1 alpha, 2 linear luminance', 'step'],
  },
  hit_flash: { ...effectRgb, mix: [0, 1, 0, 'ratio'] },
  outline: { width: [0, 16, 0, 'screen px'], ...effectRgb },
  fresnel: { exponent: [0, 64, 0, 'power (0 off)'], ...effectRgb },
  uv_scroll: { u: [-64, 64, 0, 'tiles/s'], v: [-64, 64, 0, 'tiles/s'] },
  emissive_pulse: {
    intensity: [0, 64, 0, 'linear gain'],
    frequency: [0, 64, 0, 'Hz'],
    phase: [0, 1, 0, 'cycles'],
  },
} as const;

export type MaterialSlot = keyof typeof MATERIAL_EFFECTS;
export type MaterialControls<S extends MaterialSlot> = {
  [K in keyof (typeof MATERIAL_EFFECTS)[S]]: number;
};
export type MaterialPreset = Partial<Record<MaterialSlot, readonly (readonly number[])[]>>;
export type MaterialRect = readonly [number, number, number, number];
export interface MaterialEffects {
  surface: string;
  slots: MaterialPreset;
  rects: readonly MaterialRect[];
}

export function checkMaterialSample(id: MaterialSlot, sample: readonly number[]): void {
  if (!Object.hasOwn(MATERIAL_EFFECTS, id)) throw new Error('Unknown material slot');
  const fields = Object.entries(MATERIAL_EFFECTS[id]);
  if (!Array.isArray(sample) || sample.length !== fields.length)
    throw new Error('Invalid ' + id + ' tuple');
  fields.forEach(([name, range], i) => {
    const [min, max] = range;
    const value = sample[i]!;
    if (
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (range[4] === 'step' && !Number.isInteger(value))
    )
      throw new Error('Invalid ' + id + '.' + name);
  });
}

export function checkMaterialPreset(slots: MaterialPreset): void {
  if (!slots || !Object.keys(slots).length) throw new Error('Missing material slots');
  for (const [name, rows] of Object.entries(slots)) {
    if (!Array.isArray(rows) || !rows.length) throw new Error('Missing material defaults');
    checkMaterialSample(name as MaterialSlot, rows[0]);
    let previous = -1;
    for (const row of rows.slice(1)) {
      if (
        !Array.isArray(row) ||
        !Number.isFinite(Math.fround(row[0])) ||
        typeof row[0] !== 'number' ||
        row[0] < 0 ||
        Math.fround(row[0]) <= previous
      )
        throw new Error('Expected increasing material key times in seconds');
      previous = Math.fround(row[0]);
      checkMaterialSample(name as MaterialSlot, row.slice(1));
    }
  }
}
