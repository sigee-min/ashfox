/**
 * Owner: #3715 (what a world pack can export, and the field table of the terrain block).
 * Guarantees: the reader, its checks, and the grammar card all derive from these two tables.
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
    help: 'Ground of a terrain, or paving of a path, street or square: one material, or a mix.',
  },
  structure: {
    files: ['structure'],
    forms: ['export structure <name> = "./house.ashfox" { plinth = 2b; vines = [east, west]; }'],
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
  curve: {
    forms: ['export curve <name> { distance = [0b, 40b]; cover = [1, 0.3]; between = linear; }'],
    help: 'Share of street frontage that is built on by distance, for zone.density.',
  },
  street: {
    forms: ['export street <name> { ... }'],
    help: 'A class of streets for path.street: widths, section, steps, ends and edges.',
  },
  edge: {
    forms: ['export edge <name> { ... }'],
    help: 'What stands along a street: slots, spacing, clearance and props.',
  },
  square: {
    forms: ['export square <name> { ... }'],
    help: 'The frame of a square for plaza.style and for the ends and junctions of streets.',
  },
});

/**
 * The blocks inside the body of an export: `any` and `some` are named blocks, any number or at
 * least one; `one` and `optional` are a single block without a name.
 */
export const WORLD_PACK_BODIES = deepFreeze({
  terrain: { landform: 'any' },
  surface: { layer: 'some', decoration: 'optional' },
  audio: { rule: 'some' },
  curve: {},
  street: {
    shoulder: 'optional',
    verge: 'optional',
    sidewalk: 'optional',
    steps: 'one',
    end: 'one',
    junction_square: 'optional',
  },
  edge: { item: 'some' },
  square: { ring: 'any' },
} as const);

const metres = (min: number, max: number, help: string) =>
  ({ valueKind: 'number', units: ['metre'], min, max, required: true, help }) as const;
const groundRef = (
  help: string,
  rule: Pick<WorldFieldSpec, 'required' | 'defaultText' | 'needs'>,
) => ({ valueKind: 'ref' as const, packRefs: ['surface' as const], ...rule, help });
const fact = (min: number, max: number, help: string) =>
  ({ valueKind: 'number', units: ['metre'], min, max, help }) as const;
const count = (min: number, max: number, help: string) =>
  ({ valueKind: 'int', units: ['block'], min, max, required: true, help }) as const;
const span = (min: number, max: number, help: string) =>
  ({ valueKind: 'range', units: ['block'], min, max, required: true, help }) as const;
const ratio = (min: number, max: number, help: string) =>
  ({ valueKind: 'number', units: ['plain'], min, max, required: true, help }) as const;
const choice = <const E extends readonly string[]>(enumValues: E, help: string) =>
  ({ valueKind: 'enum', enumValues, required: true, help }) as const;
const linked = <K extends WorldPackKind>(kind: K, help: string, required = true) =>
  ({ valueKind: 'ref', packRefs: [kind], required, help }) as const;
const paved = (help: string) => linked('surface', help);
const squareSize = {
  valueKind: 'size2',
  units: ['block'],
  min: 1,
  max: 256,
  required: true,
  help: 'Width and depth of the square.',
} as const;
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
  structure: {
    plinth: count(0, 16, 'Deepest plinth under the floor; 0b stands on level ground only.'),
    vines: {
      valueKind: 'enumList',
      enumValues: ['north', 'south', 'east', 'west'],
      required: true,
      help: 'Outer faces that may carry vines; [] for none.',
    },
  },
  curve: {
    distance: {
      valueKind: 'numberList',
      units: ['block'],
      min: 0,
      max: 65536,
      required: true,
      help: 'Distances along the streets from their centre, rising from the first.',
    },
    cover: {
      valueKind: 'numberList',
      units: ['plain'],
      min: 0,
      minExclusive: true,
      max: 1,
      required: true,
      help: 'Share of the frontage built on at each distance, above 0 up to 1.',
    },
    between: choice(['linear', 'step'], 'How the cover runs from one distance to the next.'),
  },
  street: {
    width: count(1, 64, 'Width of the travel way.'),
    bend: count(1, 64, 'Shortest straight run between two turns.'),
    grade: {
      ...ratio(0, 1, 'Steepest climb, rise over run: 0.5 is a half step in each block, 1 a stair.'),
      minExclusive: true,
    },
    headroom: count(2, 32, 'Height kept free over the way.'),
    setback: span(0, 64, 'Distance from the edge of the street to a facade.'),
    shore_limit: count(0, 64, 'Nearest the street may come to water; never given up.'),
    shore_wish: count(0, 256, 'Distance to water the street seeks; being off it costs length.'),
    turn_cost: count(0, 256, 'Length of street that one turn counts as when routes are compared.'),
    crossing_every: {
      ...count(
        1,
        4096,
        'Distance between crossings; crossings stand at junctions only without it.',
      ),
      required: false,
    },
    junction: paved('Surface where streets meet.'),
    crossing: paved('Surface of crossings.'),
    stair: paved('Surface of stairs and half steps.'),
    bridge: paved('Surface of bridge decks.'),
    threshold: paved('Surface of the cell before a door.'),
    edges: {
      valueKind: 'refOrList',
      packRefs: ['edge'],
      help: 'What stands along the street.',
    },
    lot_edge: linked('edge', 'What closes the front of a lot, such as a hedge or a wall.', false),
  },
  shoulder: {
    width: count(1, 8, 'Width of the shoulder on each side of the travel way.'),
    surface: paved('Surface of the shoulder.'),
  },
  verge: {
    width: count(1, 16, 'Width of the planted strip on each side.'),
    surface: paved('Surface of the strip.'),
  },
  sidewalk: {
    width: count(1, 16, 'Width of the sidewalk on each side.'),
    surface: paved('Surface of the sidewalk.'),
    curb: linked('surface', 'Surface of a curb, a line of its own beside the travel way.', false),
  },
  steps: {
    landing: span(1, 64, 'Length of a landing between steps.'),
    jag: count(0, 16, 'How far the edge of a step runs forward and back across the way.'),
    bank: paved('Surface of the bank or low wall beside a step.'),
  },
  end: { square: linked('square', 'Square in which the street ends.'), size: squareSize },
  junction_square: {
    square: linked('square', 'Square that a great junction becomes.'),
    size: squareSize,
    rank: choice(['access', 'local', 'central'], 'Lowest rank one of the streets must have.'),
    arms: {
      valueKind: 'int',
      units: ['plain'],
      min: 3,
      max: 8,
      required: true,
      help: 'Fewest arms that make the junction a square.',
    },
  },
  edge: {
    at: {
      valueKind: 'enumList',
      enumValues: [
        'drop',
        'stair',
        'terrace',
        'verge',
        'curb',
        'stair_foot',
        'wall_foot',
        'corner',
        'lot',
      ],
      required: true,
      help: 'Slots that take one: drop side, stairs, planted steps of a slope, verge, curb, foot of stairs or walls, corners of squares and junctions, lots.',
    },
    side: choice(['both', 'alternate'], 'Both sides at once, or left and right in turn.'),
    spacing: {
      ...span(1, 256, 'Distance from one to the next; write this or density.'),
      required: false,
    },
    density: { ...ratio(0, 1, 'Share of the slot cells that carry one.'), required: false },
    group: {
      valueKind: 'range',
      units: ['plain'],
      min: 1,
      max: 64,
      defaultText: '(1, 1)',
      help: 'How many stand together.',
    },
    order: choice(
      ['even', 'mixed'],
      'even keeps the shares in one repeating order, mixed draws each from the seed of its place.',
    ),
    attach: choice(['ground', 'wall', 'overhead'], 'What holds it.'),
    clear: count(0, 16, 'Free distance to doors, windows and other things along the edge.'),
    over_walk: {
      valueKind: 'enum',
      enumValues: ['true', 'false'],
      defaultText: 'false',
      help: 'true lets it reach over the way, above headroom.',
    },
  },
  item: {
    use: {
      valueKind: 'ref',
      packRefs: ['prop'],
      files: ['model', 'structure'],
      required: true,
      help: 'The prop to set.',
    },
    weight: {
      ...ratio(0, 1000, 'Relative share among the items of the edge rule.'),
      minExclusive: true,
    },
  },
  square: {
    field: paved('Surface inside the rings.'),
    center: {
      valueKind: 'ref',
      packRefs: ['prop'],
      files: ['model', 'structure'],
      help: 'One object in the middle.',
    },
    outside: { valueKind: 'refOrList', packRefs: ['edge'], help: 'What borders the square.' },
  },
  ring: {
    width: count(1, 16, 'Width of the ring; rings are written from outside to inside.'),
    surface: paved('Surface of the ring.'),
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

export const formatFieldLines = (
  table: Readonly<Record<string, WorldFieldSpec>>,
  indent: string,
): string[] =>
  Object.entries(table).map(([name, spec]) => {
    const packRefs = (spec.packRefs ?? []).map((ref) => `pack:${ref}`);
    const localRefs = (spec.localRefs ?? []).map((ref) => `local:${ref}`);
    const refs = [...packRefs, ...localRefs].join('|');
    const free = spec.valueKind === 'ref' ? 'alias.name' : spec.valueKind;
    const type = spec.enumValues?.join('|') || refs || free;
    const list = spec.valueKind === 'refOrList' ? ` or [${type}, ${type}, ...]` : '';
    const written =
      spec.valueKind === 'enumList'
        ? `[${type}, ...]`
        : spec.valueKind === 'range'
          ? '(least, most)'
          : spec.valueKind === 'numberList'
            ? '[number, ...]'
            : `${type}${list}`;
    const units = spec.units?.length ? ` [${formatAllowedUnits(spec.units)}]` : '';
    const requirement = spec.required
      ? 'required'
      : spec.defaultText
        ? `default=${spec.defaultText}`
        : 'optional';
    const needs = spec.needs ? `, when written needs ${spec.needs.join(' and ')}` : '';
    return `${indent}${name}: ${written}${units} (${requirement}${needs}) — ${spec.help}`;
  });

const WORLD_PACK_SAMPLE = [
  'ashfox 1',
  'module kit {',
  '  import "std/world/surface/terrain" as ground;',
  '  import "std/core/ambience/presets" as beds;',
  '  export terrain surface {',
  '    base = 8m; relief = 6m; sea = 4m;',
  '    top = ground.GrassTopSurface; soil = ground.DirtSurface; soil_depth = 1.5m;',
  '    rock = ground.AlpineRockSurface; rock_slope = 1;',
  '    shore = ground.BeachSandSurface; shore_width = 4b; bed = ground.RiverbedPebbleSurface;',
  '    landform cove { kind = basin; at = (0m, 0m); radius = 60m; delta = 8m; }',
  '  }',
  '  export surface lane {',
  '    layer dirt { block = ground.DirtPathSurface; weight = 6; edge = 2; }',
  '    layer grass { block = ground.GrassTopSurface; weight = 1; edge = 6; }',
  '  }',
  '  export surface flags { layer stone { block = ground.CobbleRoadSurface; weight = 1; } }',
  '  export curve bands { distance = [0b, 40b, 120b]; cover = [1, 0.7, 0.3]; between = linear; }',
  '  export street village_lane {',
  '    width = 3b; bend = 5b; grade = 0.5; headroom = 3b; setback = (0b, 2b);',
  '    shore_limit = 1b; shore_wish = 4b; turn_cost = 4b; crossing_every = 40b;',
  '    junction = lane; crossing = flags; shoulder { width = 1b; surface = lane; }',
  '    stair = flags; bridge = flags; threshold = flags;',
  '    edges = lanterns; lot_edge = hedge;',
  '    verge { width = 1b; surface = ground.GrassTopSurface; }',
  '    sidewalk { width = 1b; surface = flags; curb = flags; }',
  '    steps { landing = (3b, 7b); jag = 2b; bank = flags; }',
  '    end { square = nook; size = (7b, 7b); }',
  '    junction_square { square = nook; size = (9b, 9b); rank = central; arms = 3; }',
  '  }',
  '  export edge lanterns {',
  '    at = [drop, stair]; side = alternate; spacing = (5b, 9b);',
  '    order = even; attach = ground; clear = 1b; item lamp { use = light; weight = 1; }',
  '  }',
  '  export edge hedge {',
  '    at = [lot]; side = both; density = 1; order = mixed; attach = ground; clear = 1b;',
  '    item low { use = shrub; weight = 3; } item tall { use = light; weight = 1; }',
  '  }',
  '  export square nook {',
  '    field = lane; center = light; outside = hedge;',
  '    ring curb { width = 1b; surface = flags; }',
  '  }',
  '  export structure unit = "./house.ashfox" { plinth = 2b; vines = [east, west]; }',
  '  export prop light = "./lamp.ashfox";',
  '  export prop shrub = "./shrub.ashfox";',
  '  export audio calm { rule shore { preset = beds.OceanSurf; near_water = 12m; } }',
  '}',
].join('\n');

const BLOCK_COUNTS = {
  any: 'any number',
  some: 'at least one',
  one: 'exactly one',
  optional: 'at most one',
} as const;

export const formatWorldPackCard = (): string[] => [
  'ashfox 1 world packs',
  'A pack is one module with one named export per definition.',
  'Any kind can also forward another pack: export <kind> <name> = alias.name;',
  'In a pack, alias.name is of an import and a bare name is of the same module: top = meadow;',
  ...Object.entries(WORLD_PACK_KINDS).flatMap(([kind, rule]) => [
    '',
    `${kind} — ${rule.help}`,
    ...rule.forms.map((form) => `  ${form}`),
  ]),
  ...Object.entries(WORLD_PACK_BODIES).flatMap(([kind, blocks]) => [
    '',
    `export ${kind} <name> { ... }`,
    ...formatFieldLines(WORLD_PACK_TABLE[kind as keyof typeof WORLD_PACK_BODIES], '  '),
    ...Object.entries(blocks as Readonly<Record<string, keyof typeof BLOCK_COUNTS>>).flatMap(
      ([word, many]) => [
        `  ${word}${many === 'any' || many === 'some' ? ' <name>' : ''} { ... } (${BLOCK_COUNTS[many]})`,
        ...formatFieldLines(WORLD_PACK_TABLE[word as keyof typeof WORLD_PACK_TABLE], '    '),
      ],
    ),
  ]),
  '',
  'export structure <name> = "./house.ashfox" { ... }',
  ...formatFieldLines(WORLD_PACK_TABLE.structure, '  '),
  '',
  'Example pack:',
  WORLD_PACK_SAMPLE,
];
