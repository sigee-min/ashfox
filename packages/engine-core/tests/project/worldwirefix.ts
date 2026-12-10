/** Required world wire fields (besides id, grid and chunks) for loader fixtures; spread then set the grid. */
export const WORLD_WIRE_FIXTURE = {
  schemaVersion: 2,
  seaLevel: 0,
  heightMin: 0,
  heightMax: 16,
  heightBin: {
    layout: 'column_top_u16',
    samplesPerAxis: 4,
    spacing: 16,
    decodeMin: 0,
    decodeMax: 16,
  },
} as const;
