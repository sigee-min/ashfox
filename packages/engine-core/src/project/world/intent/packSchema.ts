/**
 * Owner: #3715 (what a world pack can export, and the field table of the terrain block).
 * Guarantees: the reader, its checks, and the language description derive from these two tables.
 */
import { AMBIENT_STAGE_BITS } from '../../../../../library/sdk/spec/ambient';
import { deepFreeze } from '../../../immutable';
import type { WorldFieldSpec, WorldPackKind, WorldUnitKind } from './types';

export const formatUnitSuffix = (unit: WorldUnitKind): string =>
  unit === 'metre' ? 'm' : unit === 'block' ? 'b' : 'plain';
export const formatAllowedUnits = (units: readonly WorldUnitKind[]): string =>
  units.map(formatUnitSuffix).join('|');

export interface WorldPackKindRule {
  /** Top kinds of the files that `export <kind> <name> = "file";` may name. */
  readonly files?: readonly string[];
  /** Schemas of the `export design` blocks that are exports of this kind. */
  readonly designs?: readonly string[];
  readonly forms: readonly string[];
  readonly help: string;
}

export const WORLD_PACK_KINDS: Readonly<Record<WorldPackKind, WorldPackKindRule>> = deepFreeze({
  terrain: {
    forms: ['export terrain <name> { ... }'],
    help: 'Heights, sea level, landforms, and ground surfaces for terrain.preset.',
  },
  surface: {
    designs: ['surface'],
    forms: [
      'export surface <name> { patch = 3b; layer <name> { block = alias.name; weight = 1; } }',
      'export design <name> : surface { ... }',
    ],
    help: 'Ground of a terrain or paving of path.surface and plaza.surface: one material, or a mix.',
  },
  structure: {
    files: ['structure'],
    forms: ['export structure <name> = "./house.ashfox";'],
    help: 'Building for place.use. Its doors become the entrances.',
  },
  prop: {
    files: ['model', 'structure'],
    forms: ['export prop <name> = "./lamp.ashfox";'],
    help: 'Still object for populate.use.',
  },
  actor: {
    files: ['model'],
    designs: ['resident', 'vehicle', 'animal'],
    forms: [
      'export actor <name> = "./bird.ashfox";',
      'export design <name> : resident|vehicle|animal { model = <import alias>; ... }',
    ],
    help: 'Moving thing for populate.use; a design adds behaviour, and flight_clearance = 4b; (b or m) makes it fly.',
  },
  look: {
    forms: ['export look <name> { preset = sunlit_voxel; ... }'],
    help: 'A look block (preset, sun, fog, clouds, weather) for world look.',
  },
  audio: {
    forms: ['export audio <name> { rule <name> { preset = alias.name; near_water = 12m; } }'],
    help: 'Ambient sound for world audio: every rule whose facts all hold plays.',
  },
});

const metres = (min: number, max: number, help: string) =>
  ({ valueKind: 'number', units: ['metre'], min, max, required: true, help }) as const;
const groundRef = (
  help: string,
  rule: Pick<WorldFieldSpec, 'required' | 'defaultText' | 'needs'>,
) => ({ valueKind: 'ref' as const, packRefs: ['surface' as const], ...rule, help });
const fact = (min: number, max: number, help: string) =>
  ({ valueKind: 'number', units: ['metre'], min, max, help }) as const;
const AMBIENCE_STAGES = Object.keys(AMBIENT_STAGE_BITS).filter((stage) => stage !== 'all');
const length = (valueKind: 'height' | 'dist', help: string) =>
  ({ valueKind, units: ['block', 'metre'], min: 0, max: 64, help }) as const;

export const WORLD_PACK_TABLE = deepFreeze({
  terrain: {
    base: metres(-1024, 1024, 'Ground height before relief and landforms.'),
    relief: metres(0, 512, 'Height of the rolling noise added to the base; 0m is flat.'),
    sea: metres(-1024, 1024, 'Sea level; ground below it is under water.'),
    max_slope: {
      valueKind: 'int',
      units: ['plain'],
      min: 0,
      max: 64,
      defaultText: '2',
      help: 'Largest step to a neighbour cell, in half blocks, that still takes a building.',
    },
    top: groundRef('Surface of the ground where no other role applies.', { required: true }),
    soil: groundRef('Surface below the skin, down to soil_depth.', {
      defaultText: 'top',
      needs: ['soil_depth'],
    }),
    rock: groundRef('Surface of steep cells, and of the ground below soil_depth.', {
      defaultText: 'top',
      needs: ['rock_slope', 'soil_depth'],
    }),
    shore: groundRef('Surface of dry cells within shore_width of water.', {
      defaultText: 'top',
      needs: ['shore_width'],
    }),
    bed: groundRef('Surface of the ground under water.', { defaultText: 'top' }),
    soil_depth: length('height', 'Depth of the soil under the skin.'),
    rock_slope: {
      valueKind: 'number',
      units: ['plain'],
      min: 0,
      max: 64,
      help: 'Rise over run from which a dry cell is steep; 1 is 45 degrees.',
    },
    shore_width: length('dist', 'Width of the shore from the water, in whole blocks.'),
  },
  decoration: {
    use: {
      valueKind: 'ref',
      packRefs: ['prop'],
      files: ['model'],
      required: true,
      help: 'A prop with a model file: small detail on one cell that blocks nothing. Large, solid or moving things go through populate.',
    },
    density: {
      valueKind: 'number',
      units: ['plain'],
      min: 0,
      max: 1,
      required: true,
      help: 'Share of the free cells of the surface that carry one.',
    },
  },
  surface: {
    patch: {
      valueKind: 'int',
      units: ['block'],
      min: 1,
      max: 64,
      defaultText: '3b',
      help: 'Size of the noise patches in whole blocks.',
    },
  },
  layer: {
    block: {
      valueKind: 'ref',
      required: true,
      help: 'A surface, or a form = full block.',
    },
    weight: {
      valueKind: 'number',
      units: ['plain'],
      min: 0,
      max: 1000,
      required: true,
      help: 'Relative share in the middle of a paving and on the ground; some layer must be above 0.',
    },
    edge: {
      valueKind: 'number',
      units: ['plain'],
      min: 0,
      max: 1000,
      help: 'Relative share at the border, the weight when left out; some layer must be above 0.',
    },
  },
  landform: {
    kind: {
      valueKind: 'enum',
      enumValues: ['basin', 'ridge'],
      required: true,
      help: 'A basin lowers the ground, a ridge raises it.',
    },
    at: {
      valueKind: 'coord2',
      units: ['metre'],
      min: -32768,
      max: 32768,
      required: true,
      help: 'Centre (x, z) from the terrain centre.',
    },
    radius: {
      ...metres(0, 32768, 'Distance at which the landform fades out.'),
      minExclusive: true,
    },
    delta: { ...metres(0, 1024, 'Depth of a basin or height of a ridge.'), minExclusive: true },
    retain_water: {
      valueKind: 'enum',
      enumValues: ['true', 'false'],
      defaultText: 'true',
      help: 'Of a basin: false lets its water out, so no lake stands in it above sea level.',
    },
  },
  audio: {},
  rule: {
    preset: {
      valueKind: 'ref',
      required: true,
      help: 'A design : ambience_preset.',
    },
    near_water: fact(0, 256, 'Only within this distance of water.'),
    above: fact(-1024, 1024, 'Only at this height above sea level or higher.'),
    below: fact(-1024, 1024, 'Only lower than this height above sea level.'),
    stages: {
      valueKind: 'enumList',
      enumValues: AMBIENCE_STAGES,
      help: 'Only at these times of day.',
    },
    space: {
      valueKind: 'enum',
      enumValues: ['inside', 'outside'],
      help: 'Only inside buildings, or only outside them.',
    },
  },
} satisfies Readonly<Record<string, Readonly<Record<string, WorldFieldSpec>>>>);
