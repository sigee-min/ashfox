/**
 * Owner: #3715 (what a world pack can export, and the field table of the terrain block).
 * Guarantees: the reader, its checks, and the language description derive from these two tables.
 */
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
  district: {
    forms: ['export district <name> { ... }'],
    help: 'A local set of zones (on = terrain), paths, plazas, placements, populations, volumes and nested districts.',
  },
  terrain: {
    forms: ['export terrain <name> { ... }'],
    help: 'Heights, sea level, landforms, and ground surfaces for terrain.preset.',
  },
  terrain_source: {
    forms: ['export terrain_source <name> { preset = alias.name; size = (256m, 256m); ... }'],
    help: 'One terrain of a world, for terrain.source: the fields of a terrain block except priority, with its volume and district blocks.',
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
    forms: [
      'export structure <name> = "./house.ashfox" { plinth = 2b; foundation = stone; vines = [east, west]; }',
    ],
    help: 'Building for place.use. Its doors become the entrances.',
  },
  block: {
    designs: ['crossed_block'],
    forms: ['export design <name> : crossed_block { base = alias.name; }'],
    help: 'A passable cutout block in one ground cell.',
  },
  prop: {
    files: ['model', 'structure'],
    forms: ['export prop <name> = "./lamp.ashfox";', 'export prop <name> = alias.design;'],
    help: 'Still object for populate.use: a file, or a named design of a structure file.',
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
  quality: {
    designs: ['quality_profile'],
    forms: ['export design <name> : quality_profile { base = balanced; }'],
    help: 'World rendering profile.',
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
  light: {
    files: ['model', 'structure'],
    forms: ['export light <name> = "./lamp.ashfox" { separation = 8b; ... plinth = alias.name; }'],
    help: 'A road light for street.lights, square.center and at.use: its model and where the planner may stand it.',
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
  district: {},
  terrain: { landform: 'any' },
  terrain_source: {},
  surface: { layer: 'some', decoration: 'optional' },
  audio: { rule: 'some' },
  curve: {},
  street: {
    shoulder: 'optional',
    verge: 'optional',
    profile: 'optional',
    band: 'any',
    sidewalk: 'optional',
    waterfront: 'optional',
    steps: 'one',
    end: 'one',
    junction_square: 'optional',
  },
  edge: { item: 'some' },
  light: {},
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
      defaultText: 'soil',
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
      packRefs: ['prop', 'block'],
      files: ['model'],
      required: true,
      help: 'A crossed block or a model prop: small detail on one cell that blocks nothing. Large, solid or moving things go through populate.',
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
      help: 'Relative share in a shoulder, the weight when left out; some layer must be above 0.',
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
    foundation: linked(
      'surface',
      'Faces the plinth and the cut or fill edge of its lot; a plinth above 0b needs it.',
      false,
    ),
    vines: {
      valueKind: 'enumList',
      enumValues: ['north', 'south', 'east', 'west'],
      required: true,
      help: 'Faces that what grows from the top of a wall may drape; [] for none.',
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
    width: {
      ...count(1, 64, 'Constant width of the travel way; state it or a profile.'),
      required: false,
    },
    bend: count(1, 64, 'Radius of the tightest turn.'),
    grade: {
      ...ratio(0, 1, 'Steepest climb, rise over run: 0.5 is a half step in each block, 1 a stair.'),
      minExclusive: true,
    },
    headroom: count(2, 32, 'Height kept free over the way.'),
    setback: span(0, 64, 'Distance from the edge of the street to a facade.'),
    shore_limit: count(0, 64, 'Nearest the street may come to water; never given up.'),
    shore_wish: count(0, 256, 'Distance to water the street seeks; being off it costs length.'),
    turn_cost: count(0, 256, 'Length of street that one turn counts as when routes are compared.'),
    span: count(
      0,
      256,
      'Longest deck of one pier over water; no two piers come closer. 0b lays none.',
    ),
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
    edges: {
      valueKind: 'refOrList',
      packRefs: ['edge'],
      help: 'What stands along the street.',
    },
    lot_edge: linked('edge', 'What closes the front of a lot, such as a hedge or a wall.', false),
    lights: linked(
      'light',
      'Road lights at junctions, entrances and, with a spacing, between.',
      false,
    ),
  },
  profile: {
    distance: {
      valueKind: 'numberList',
      units: ['block'],
      min: 0,
      max: 65536,
      required: true,
      help: 'Distances along the street, rising, from its end with the lesser x, then z.',
    },
    width: {
      valueKind: 'numberList',
      units: ['block'],
      min: 1,
      max: 64,
      required: true,
      help: 'Width of the travel way at each distance.',
    },
  },
  band: {
    offset: {
      valueKind: 'int',
      units: ['block'],
      min: -32,
      max: 32,
      required: true,
      help: 'Centre of the band from the centre line; positive is +z where the street runs +x.',
    },
    width: count(1, 64, 'Width of the band.'),
    surface: paved('Surface of the band.'),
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
    rise: {
      valueKind: 'height',
      units: ['block'],
      min: 0,
      max: 0.5,
      required: true,
      help: 'How high curb and sidewalk stand over the way: 0b or 0.5b.',
    },
  },
  waterfront: {
    surface: paved('Surface of the quay between the street and the water.'),
    wall: paved('Surface of the wall face that goes down into the water.'),
    coping: paved('Surface of the stones along the edge at the water.'),
    reach: count(1, 64, 'Farthest water from the street that the quay is built out to.'),
    steps: {
      ...count(1, 16, 'Width of the water stair beside each thing that berths along the street.'),
      required: false,
    },
  },
  steps: {
    flight: count(2, 64, 'Longest climb along the way before a landing.'),
    landing: span(1, 64, 'Shortest and longest level landing between two flights.'),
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
    side: choice(
      ['both', 'alternate', 'water', 'land'],
      'Both sides at once, left and right in turn, or only the side nearer to or farther from water.',
    ),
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
    attach: choice(['ground', 'wall'], 'What holds it.'),
    clear: count(0, 16, 'Free distance to doors, windows and other things along the edge.'),
    post: {
      valueKind: 'ref',
      packRefs: ['prop'],
      files: ['model', 'structure'],
      help: 'Makes a run along the slot, with this post at both ends.',
    },
    from: {
      valueKind: 'enum',
      enumValues: ['foot', 'top'],
      help: 'Of attach = wall: where on the wall it starts.',
    },
    reach: {
      ...span(0, 64, 'Of attach = wall: how far it grows from its start.'),
      required: false,
    },
  },
  item: {
    use: {
      valueKind: 'ref',
      packRefs: ['prop', 'block'],
      files: ['model', 'structure'],
      required: true,
      help: 'The prop or block to set.',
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
      packRefs: ['prop', 'light'],
      files: ['model', 'structure'],
      help: 'One object in the middle.',
    },
    outside: { valueKind: 'refOrList', packRefs: ['edge'], help: 'What borders the square.' },
    bypass: {
      ...count(1, 16, 'Width kept free round the centre; a square with a centre states it.'),
      required: false,
    },
  },
  ring: {
    width: count(1, 16, 'Width of the ring; rings are written from outside to inside.'),
    surface: paved('Surface of the ring.'),
    edges: { valueKind: 'refOrList', packRefs: ['edge'], help: 'What the ring carries.' },
    opening: {
      ...count(1, 16, 'Least width of the gaps where streets and doors cross what it carries.'),
      required: false,
      needs: ['edges'],
    },
  },
  light: {
    spacing: {
      ...count(1, 256, 'Urban: most distance between lamps along a run; left out, anchors only.'),
      required: false,
    },
    separation: count(1, 64, 'Least distance to any other road light.'),
    clear: count(0, 8, 'Free cells round the foot: walks, door views and other things.'),
    rise: {
      ...ratio(0, 1, 'Most the ground round the foot may differ; a difference takes a plinth.'),
      units: ['block'],
    },
    plinth: paved('Surface of the one-block plinth on a slope.'),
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
      valueKind: 'refList',
      help: 'Only at these times of day.',
    },
    space: {
      valueKind: 'enum',
      enumValues: ['inside', 'outside'],
      help: 'Only inside buildings, or only outside them.',
    },
  },
} satisfies Readonly<Record<string, Readonly<Record<string, WorldFieldSpec>>>>);
