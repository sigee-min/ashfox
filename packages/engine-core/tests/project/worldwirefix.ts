import {
  WORLD_HEIGHT_BIN_LAYOUT,
  WORLD_MANIFEST_SCHEMA_VERSION,
} from '../../../../packages/library/sdk/spec/worldManifest';

/** Required world wire fields (besides id, grid and chunks) for loader fixtures; spread then set the grid. */
export const WORLD_WIRE_FIXTURE = {
  schemaVersion: WORLD_MANIFEST_SCHEMA_VERSION,
  seaLevel: 0,
  heightMin: 0,
  heightMax: 16,
  heightBin: {
    layout: WORLD_HEIGHT_BIN_LAYOUT,
    samplesPerAxis: 4,
    spacing: 16,
    decodeMin: 0,
    decodeMax: 16,
  },
} as const;
