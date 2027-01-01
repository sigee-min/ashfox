/**
 * Owner: #3715 (single world intent field table, derived types, and cross-field rules).
 * Guarantees: adding a field requires one row in WORLD_FIELD_TABLE; block types, parsing,
 * defaults, validation, and the language description all derive from it.
 */
import { wholeRegionalBricks } from '../../../../../library/sdk/spec/regionalIndex';
import { WATER_BODY_KINDS } from '../../../../../library/sdk/spec/water';
import { CAMERA_FOCUS_MODES } from '../../../../../library/sdk/spec/camera';
import { STOCK_QUALITY, type LookQualityTier } from '../../../../../library/sdk/spec/look';
import type { closedRing } from '../../../math/terrainMask';
import { deepFreeze } from '../../../immutable';
import { WORLD_BACKGROUNDS, type RawDeclaredPreview } from '../../directory/previewDecl';
import type { SourceSpan } from '../../source/contract';
import type {
  DiagSink,
  ParsedWorldField,
  WorldFieldSpec,
  WorldImportSpec,
  WorldLocalKind,
  WorldPackKind,
  WorldResolvedRef,
} from './types';

export const REGION_TILE_MM = 64000;
export const validWorldBlock = (blockMm: number) => wholeRegionalBricks(REGION_TILE_MM / blockMm);

type WorldSchema = Readonly<Record<string, Readonly<Record<string, WorldFieldSpec>>>>;
const PLAIN = ['plain'] as const;
const METRE = ['metre'] as const;
const BLOCK_OR_METRE = ['block', 'metre'] as const;

const field = <const S extends Omit<WorldFieldSpec, 'help'>>(spec: S, help: string) =>
  ({ ...spec, help }) as S & { readonly help: string };
const enumField = <const E extends readonly string[], const R extends boolean = false>(
  enumValues: E,
  help: string,
  required: R = false as R,
) => ({ valueKind: 'enum' as const, enumValues, required, help });
const packRef = <const K extends readonly WorldPackKind[], const R extends boolean = false>(
  packRefs: K,
  help: string,
  required: R = false as R,
) => ({ valueKind: 'ref' as const, packRefs, required, help });
const localRef = <const K extends readonly WorldLocalKind[], const R extends boolean = false>(
  localRefs: K,
  help: string,
  required: R = false as R,
) => ({ valueKind: 'ref' as const, localRefs, required, help });
const localList = <const K extends readonly WorldLocalKind[]>(localRefs: K, help: string) => ({
  valueKind: 'refList' as const,
  localRefs,
  defaultText: '[]' as const,
  help,
});

const lensNumber = (help: string) => ({ valueKind: 'number' as const, units: PLAIN, help });
const viewPoint = (help: string) => field({ valueKind: 'coord3', units: BLOCK_OR_METRE }, help);

const supportField = (help: string) => ({
  valueKind: 'enum' as const,
  enumValues: ['land', 'shore', 'water'] as const,
  defaultText: 'land' as const,
  help,
});

const WORLD_FIELD_TABLE = deepFreeze({
  world: {
    seed: field(
      { valueKind: 'int', units: PLAIN, min: 0, max: 2147483647, required: true },
      'Non-negative integer that makes terrain, placement, and ids reproducible.',
    ),
    block: field(
      { valueKind: 'length', units: METRE, min: 0, minExclusive: true, max: 64, required: true },
      'Side length of one voxel block in metres.',
    ),
    quality: packRef(['quality'], 'Named rendering profile and optional art policy.'),
    look: packRef(['look'], 'Optional pack export for sky, sun, fog, clouds, and weather.'),
    audio: packRef(['audio'], 'Optional pack export for ambient sound.'),
    water: field(
      { valueKind: 'ref' },
      'Alias of an imported water module; its presets and derive rules replace the default ones.',
    ),
    eye_above: field(
      { valueKind: 'length', units: METRE, min: 0, minExclusive: true, needs: ['travel'] },
      'Greatest height of a camera over the ground or water under it; a build needs it.',
    ),
    travel: field(
      {
        valueKind: 'size2',
        units: METRE,
        min: 0,
        minExclusive: true,
        max: 65536,
        needs: ['projection_scale'],
      },
      'Width and depth (w, d) about the terrain centre that cameras move in; a build needs it.',
    ),
    projection_scale: field(
      { valueKind: 'number', units: PLAIN, min: 0, minExclusive: true, needs: ['eye_above'] },
      'Greatest pixels per unit at unit depth, rows / (2 tan(vertical fov / 2)); a build needs it.',
    ),
  },
  terrain: {
    source: packRef(
      ['terrain_source'],
      'A terrain_source export that defines this terrain; write only priority beside it.',
    ),
    boundary: field(
      {
        valueKind: 'enum',
        enumValues: ['polygon', 'spline'],
        needs: ['priority', 'boundary_x', 'boundary_z'],
      },
      'Clockwise closed boundary in the source frame.',
    ),
    boundary_x: field(
      { valueKind: 'numberList', units: ['block'], min: -65536, max: 65536, needs: ['boundary'] },
      'Local X controls of the boundary.',
    ),
    boundary_z: field(
      { valueKind: 'numberList', units: ['block'], min: -65536, max: 65536, needs: ['boundary'] },
      'Local Z controls of the boundary.',
    ),
    runoff: field(
      { valueKind: 'enum', enumValues: ['dry'], needs: ['priority'] },
      'Exclude the surface footprint from drainage.',
    ),
    water_policy: field(
      { valueKind: 'enum', enumValues: ['declared'] },
      'On the domain: no automatic streams, and only the water that the sources ask for.',
    ),
    river_widths: field(
      { valueKind: 'numberList', units: METRE, min: 0.25, max: 128 },
      'Nondecreasing headwater, trunk and mouth widths of automatic reaches on the domain.',
    ),
    cover_patch_period: field(
      { valueKind: 'dist', units: ['block'], min: 1, max: 1024 },
      'On the domain: noise lattice spacing in whole blocks for mixing ground covers; default 9b.',
    ),
    outcrop_slope: field(
      {
        valueKind: 'number',
        units: ['plain'],
        min: 0.25,
        max: 8,
        needs: ['outcrop_span', 'outcrop_mass', 'outcrop_relief'],
      },
      'On the domain: rise over run above which dry ground breaks into rock ledges.',
    ),
    outcrop_span: field(
      { valueKind: 'length', units: METRE, min: 2, max: 64, needs: ['outcrop_slope'] },
      'Distance across which the slope of the blended surface is measured.',
    ),
    outcrop_mass: field(
      { valueKind: 'length', units: METRE, min: 4, max: 256, needs: ['outcrop_slope'] },
      'Width of one rock mass, which has its own ledge height and start, from the world seed.',
    ),
    outcrop_relief: field(
      { valueKind: 'length', units: METRE, min: 2, max: 32, needs: ['outcrop_slope'] },
      'Greatest distance that a column moves up or down from the blended surface.',
    ),
    priority: field(
      { valueKind: 'int', units: ['plain'], min: 0, max: 16, needs: ['at'] },
      'Relative influence in powers of two. A scoped terrain needs a world origin.',
    ),
    weight: field(
      { valueKind: 'number', units: ['plain'], min: 0, max: 16, needs: ['priority'] },
      'Nonnegative source multiplier. Zero disables the source.',
    ),
    transition: field(
      { valueKind: 'dist', units: ['block'], min: 0, max: 32767, needs: ['priority'] },
      'Inward fade width at each horizontal edge.',
    ),
    climate: field(
      { valueKind: 'range', units: ['plain'], min: 0, max: 100, needs: ['priority'] },
      'Half-open interval on the seeded climate field.',
    ),
    altitude: field(
      { valueKind: 'range', units: ['block'], min: -16383, max: 16383, needs: ['priority'] },
      'Half-open height band in absolute blocks.',
    ),
    depth: field(
      { valueKind: 'range', units: ['block'], min: 0, max: 32767, needs: ['priority'] },
      'Half-open band below the local surface.',
    ),
    profile: field(
      { valueKind: 'enum', enumValues: ['slope', 'canyon', 'spine', 'scarp'], needs: ['priority'] },
      'Spline cross-section. Slope takes falloff, canyon cuts, spine sharpens and scarp rises on the positive cross-product side.',
    ),
    gullies: field(
      { valueKind: 'numberList', units: METRE, min: 0, minExclusive: true, needs: ['profile'] },
      'Gully spacing and depth in metres on a spine or scarp. Omit for zero incision.',
    ),
    erosion: field(
      { valueKind: 'number', units: ['plain'], min: 0, max: 1, needs: ['priority'] },
      'Fraction of loose cover available for downhill transport above the angle of repose.',
    ),
    terrace: field(
      {
        valueKind: 'height',
        units: ['block'],
        min: 0,
        max: 16383,
        minExclusive: true,
        needs: ['priority'],
      },
      'Positive spacing of steps in elevation.',
    ),
    phase: field(
      { valueKind: 'height', units: ['block'], min: 0, max: 16383, needs: ['terrace'] },
      'Elevation of the first terrace within a step.',
    ),
    axis_x: field(
      { valueKind: 'numberList', units: ['block'], min: -65536, max: 65536, needs: ['priority'] },
      'Local X coordinates of the spline controls.',
    ),
    axis_z: field(
      { valueKind: 'numberList', units: ['block'], min: -65536, max: 65536, needs: ['priority'] },
      'Local Z coordinates of the spline controls.',
    ),
    width: field(
      { valueKind: 'numberList', units: ['block'], min: 1, max: 65536, needs: ['priority'] },
      'Radius at each spline control.',
    ),
    relief: field(
      { valueKind: 'numberList', units: ['block'], min: -16383, max: 16383, needs: ['priority'] },
      'Signed relief at each spline control.',
    ),
    falloff: field(
      {
        valueKind: 'numberList',
        units: ['plain'],
        min: 0,
        max: 16,
        minExclusive: true,
        needs: ['priority'],
      },
      'Positive radial falloff exponent at each control.',
    ),
    preset: packRef(['terrain'], 'Pack export defining heights, sea level, and landforms.', true),
    size: field(
      { valueKind: 'size2', units: METRE, min: 0, minExclusive: true, max: 65536, required: true },
      'Terrain width and depth in metres, written as (w, d).',
    ),
    datum: field(
      { valueKind: 'height', units: METRE, min: -1024, max: 1024, defaultText: '0m' },
      'Vertical reference height in metres on half-block ticks; defaults to 0m.',
    ),
    at: field(
      { valueKind: 'coord3', units: METRE, min: -32768, max: 32768 },
      'Optional 3D terrain origin offset (x, y, z) in metres; requires frame.',
    ),
    frame: enumField(['world', 'local'], 'Coordinate space for terrain at (world or local).'),
  },
  zone: {
    on: localRef(['terrain'], 'Local terrain block that hosts this zone.', true),
    scale: enumField(['small', 'medium', 'large'], 'Zone size class; central needs medium+.', true),
    density: packRef(
      ['curve'],
      'Pack curve of the share of street frontage that is built on, by distance along the streets.',
      true,
    ),
    civic: localRef(
      ['plaza'],
      'Plaza of the zone that the density curve is measured from, by distance along the streets; required with a plaza block in the zone.',
    ),
    loops: field(
      { valueKind: 'number', units: PLAIN, min: 0, max: 1 },
      'Share of street ends that join another street, 0 for none; required with a path block in the zone.',
    ),
    walk_width: field(
      { valueKind: 'int', units: PLAIN, min: 1, max: 16 },
      'Width in whole blocks of the walk to each door; required with a place block in the zone.',
    ),
    walk_surface: packRef(
      ['surface'],
      'Pack surface of the walk to each door; required with a place block in the zone.',
    ),
    size: field(
      { valueKind: 'size2', units: BLOCK_OR_METRE, min: 0, minExclusive: true, max: 65536 },
      'Optional width and depth (w, d); omit size and at to cover the terrain.',
    ),
    at: field(
      { valueKind: 'coord2', units: BLOCK_OR_METRE, min: -32768, max: 32768 },
      'Optional 2D zone center (x, z) in blocks or metres; requires frame.',
    ),
    frame: enumField(['terrain', 'world'], 'Coordinate space for zone at (terrain or world).'),
  },
  path: {
    in: localRef(['zone'], 'Local zone block that contains this path.', true),
    rank: enumField(['access', 'local', 'central'], 'Network tier; central forbids small.', true),
    from: localRef(['path', 'plaza'], 'Optional local path or plaza where this path starts.'),
    to: localRef(['path', 'plaza'], 'Optional local path or plaza where this path ends.'),
    links: localList(['path', 'plaza'], 'Optional connected paths or plazas, written as [a, b].'),
    street: packRef(['street'], 'Pack street class: width, section, steps, ends and edges.', true),
    surface: packRef(['surface'], 'Pack surface of the travel way.', true),
    pier: packRef(
      ['surface'],
      'Deck surface of a supported pier over water; without it the path stays on land.',
    ),
  },
  plaza: {
    in: localRef(['zone'], 'Local zone block that contains this plaza.', true),
    size: field(
      {
        valueKind: 'size2',
        units: BLOCK_OR_METRE,
        min: 0,
        minExclusive: true,
        max: 4096,
        required: true,
      },
      'Plaza width and depth (w, d) in blocks or metres.',
    ),
    at: field(
      { valueKind: 'coord2', units: BLOCK_OR_METRE, min: -32768, max: 32768 },
      'Optional 2D plaza center (x, z) in blocks or metres; requires frame.',
    ),
    frame: enumField(['zone', 'terrain', 'world'], 'Coordinate space for plaza at.'),
    tolerance: field(
      {
        valueKind: 'dist',
        units: BLOCK_OR_METRE,
        min: 0,
        max: 4096,
        defaultText: '0b',
        needs: ['at', 'frame'],
      },
      'How far from at the plaza may be moved to fit the ground.',
    ),
    links: localList(['path', 'plaza'], 'Optional connected paths or plazas, written as [a, b].'),
    style: packRef(['square'], 'Pack square: its field, rings, centre and surroundings.', true),
  },
  place: {
    mount: field(
      {
        valueKind: 'enum',
        enumValues: ['floor', 'ceiling', 'north', 'east', 'south', 'west', 'floating'],
        needs: ['at'],
      },
      'Contact normal, or floating for an explicit free transform.',
    ),
    owner: field(
      { valueKind: 'ref', localRefs: ['place'], needs: ['at'] },
      'The single placement carrying this contact.',
    ),
    search: field(
      { valueKind: 'range', units: ['block'], min: -16383, max: 16383, needs: ['at'] },
      'Inclusive signed vertical offsets from at, in whole blocks. Closest first, lower first on ties.',
    ),
    clearance: field(
      { valueKind: 'height', units: ['block'], min: 0, max: 16383 },
      'Free height beyond the structure, below for a ceiling mount.',
    ),
    join: field(
      {
        valueKind: 'enum',
        enumValues: ['bridge', 'stairs', 'column', 'hanging'],
        needs: ['start', 'end'],
      },
      'Join two sockets with repeated copies of the structure.',
    ),
    start: field({ valueKind: 'ref', needs: ['join'] }, 'First place.socket of a join.'),
    end: field({ valueKind: 'ref', needs: ['join'] }, 'Last place.socket of a join.'),
    at: field(
      { valueKind: 'coord3', units: ['block'] },
      'Fixed world origin of one structure, in blocks from the domain centre.',
    ),
    turn: field(
      { valueKind: 'int', units: PLAIN, min: 0, max: 3, needs: ['at'] },
      'Quarter turns from south towards east.',
    ),
    in: localRef(['zone'], 'Local zone block where structures are placed.', true),
    use: field(
      { valueKind: 'refOrList', packRefs: ['structure'], required: true },
      'Structure to place, or [a, b, ...] with at least two that alternate in that order.',
    ),
    count: field(
      { valueKind: 'int', units: PLAIN, min: 1, max: 10000, required: true },
      'Exact whole number of structures to place, from 1 to 10000.',
    ),
    front: localRef(['path', 'plaza'], 'Optional local path or plaza that lots should face.'),
    side: enumField(
      ['water', 'land'],
      'Which side of the path named in front the lots stand on: the one nearer water, or the other.',
    ),
    support: supportField(
      'land stands on dry ground; shore stands across the bank, entry and approach dry and the rest over water; water stands on the water surface.',
    ),
  },
  at: {
    use: packRef(['structure', 'prop', 'actor', 'block'], 'Asset to place once.', true),
    position: field(
      { valueKind: 'coord3', units: BLOCK_OR_METRE, required: true },
      'Signed world position (x, y, z) in blocks or metres. Grid fixtures address whole cells.',
    ),
    facing: enumField(['south', 'east', 'north', 'west'], 'World direction of the front.', true),
    mount: enumField(['floor', 'floating'], 'Require support below, or explicitly float.'),
  },
  populate: {
    along: localRef(['path', 'plaza'], 'Linear target path or plaza; pair with spacing or count.'),
    in: localRef(['zone'], 'Area target zone; pair with density or count.'),
    use: packRef(
      ['prop', 'actor', 'block'],
      'Pack block, prop or actor export to scatter or spawn.',
      true,
    ),
    spacing: field(
      { valueKind: 'dist', units: BLOCK_OR_METRE, min: 1, max: 4096 },
      'Distance between items in blocks or metres; use only with along.',
    ),
    density: field(
      { valueKind: 'number', units: PLAIN, min: 0, minExclusive: true, max: 1 },
      'Share of area to fill, above 0 up to 1; use only with in.',
    ),
    count: field(
      { valueKind: 'int', units: PLAIN, min: 1, max: 100000 },
      'Exact whole number of items, from 1 to 100000.',
    ),
    support: supportField(
      'land is dry ground; shore is dry ground beside water; water is the water surface. Leave it out for a flying actor.',
    ),
  },
  preview: {
    camera: enumField(
      ['perspective', 'top', 'front', 'back', 'left', 'right'],
      'Projection: top is a map from above.',
    ),
    at: viewPoint('Camera point (x, y, z) from the terrain centre, y up.'),
    target: viewPoint('Point (x, y, z) that the camera looks at.'),
    size: field(
      { valueKind: 'size2', units: PLAIN },
      'Picture (width, height) in pixels, 16 to 2048.',
    ),
    stage: field({ valueKind: 'ref' }, 'Timeline stage identifier.'),
    weather: enumField(['clear', 'rain', 'snowstorm', 'ashfall'], 'Replaces that of the look.'),
    rain: lensNumber('Rain, 0 to 1; replaces that of the look.'),
    wetness: lensNumber('Wetness, 0 to 1; replaces that of the look.'),
    look: field(
      { valueKind: 'ref' },
      'A look preset such as golden_hour; replaces that of the world.',
    ),
    quality: enumField(Object.keys(STOCK_QUALITY) as LookQualityTier[], 'Quality tier.'),
    background: enumField(WORLD_BACKGROUNDS, 'transparent leaves out the sky and keeps its light.'),
  },
} as const satisfies WorldSchema);

// The world row owns the priority of a source, and a source never names another.
const { source: _, priority: __, ...sourceFields } = WORLD_FIELD_TABLE.terrain;
export const TERRAIN_SOURCE_TABLE = deepFreeze(sourceFields);

const riverAxis = (help: string) =>
  field(
    { valueKind: 'numberList', units: ['block'], min: -65536, max: 65536, required: true },
    help,
  );
const riverLength = (help: string) =>
  field({ valueKind: 'number', units: METRE, min: 0, minExclusive: true, required: true }, help);
export const WORLD_RIVER_TABLE = deepFreeze({
  axis_x: riverAxis('Local X cells in downstream order.'),
  axis_z: riverAxis('Local Z cells in downstream order.'),
  levels: field(
    { valueKind: 'numberList', units: METRE, required: true },
    'Absolute water elevations in metres, never rising.',
  ),
  width: riverLength('Full wet width in metres.'),
  depth: riverLength('Minimum bed depth below the local water surface in metres.'),
  outlet: enumField(['sea', 'lake', 'river'], 'Receiving water at the last cell.', true),
  receiver: field({ valueKind: 'ref' }, 'Name of the receiving river for a river outlet.'),
});

const coverAxis = (needs: string[], help: string) =>
  field({ valueKind: 'numberList', units: METRE, min: -262144, max: 262144, needs }, help);
export const WORLD_COVER_TABLE = deepFreeze({
  preset: packRef(['terrain'], 'Use only this terrain family on the exposed face.', true),
  elevation: field(
    { valueKind: 'range', units: METRE, min: -262144, max: 262144 },
    'Dry top face above sea level, inclusive start and exclusive end.',
  ),
  water_depth: field(
    { valueKind: 'range', units: METRE, min: 0, max: 262144 },
    'Wet bed below local water, inclusive start and exclusive end.',
  ),
  boundary: field(
    { valueKind: 'enum', enumValues: ['polygon', 'spline'], needs: ['boundary_x', 'boundary_z'] },
    'Clockwise world outline in metres.',
  ),
  boundary_x: coverAxis(['boundary'], 'World X controls.'),
  boundary_z: coverAxis(['boundary'], 'World Z controls.'),
  exclude_x: coverAxis(['boundary', 'exclude_z'], 'World X controls of an excluded outline.'),
  exclude_z: coverAxis(['boundary', 'exclude_x'], 'World Z controls of an excluded outline.'),
  fade: field(
    { valueKind: 'length', units: METRE, min: 0, max: 262144 },
    'Inward patch transition on every edge in metres.',
  ),
  patch: field(
    {
      valueKind: 'dist',
      units: BLOCK_OR_METRE,
      min: 0,
      minExclusive: true,
      max: 65536,
      needs: ['fade'],
    },
    'Width of seeded patches in whole blocks.',
  ),
});

export const DISTRICT_TABLE = deepFreeze({
  use: packRef(['district'], 'District export in an imported module.', true),
  origin: field(
    { valueKind: 'coord3', units: BLOCK_OR_METRE, required: true },
    'Origin in the containing frame, in blocks or metres.',
  ),
  turn: field(
    { valueKind: 'int', units: PLAIN, min: 0, max: 3, required: true },
    'Quarter turns from south towards east.',
  ),
});

const controls = (help: string, min: number, max: number) =>
  field({ valueKind: 'numberList', units: ['block'], min, max }, help);

// At period p, trilinear integer weights sum to (2p)(4p)(2p).
// With 16-bit corners, 16 * 1024 ** 3 * 65536 = 2 ** 50, exact in a Number.
export const WORLD_VOLUME_TABLE = deepFreeze({
  start: field(
    { valueKind: 'ref', needs: ['end'] },
    'Required sweep entrance, a named mouth, sweep endpoint or place.socket.',
  ),
  end: field(
    { valueKind: 'ref', needs: ['start'] },
    'Required sweep exit, a named mouth, sweep endpoint or place.socket.',
  ),
  lanes: field(
    { valueKind: 'int', units: PLAIN, min: 1, max: 16, needs: ['start'] },
    'Clear route width in whole cells.',
  ),
  clearance: field(
    { valueKind: 'height', units: ['block'], min: 2, max: 16383, needs: ['start'] },
    'Required common headroom over steps.',
  ),
  outward: enumField(
    ['north', 'south', 'east', 'west'],
    'Normal of the opening on a rectangular cut.',
  ),

  op: enumField(
    ['union', 'intersection', 'subtract', 'protect', 'fill'],
    'Apply in written order. Protected solids survive all cuts.',
    true,
  ),
  preset: field({ valueKind: 'ref' }, 'Explicit preset from the selected water module.'),
  body: enumField(WATER_BODY_KINDS, 'Water profile kind for a bounded fill.'),
  outlet: field({ valueKind: 'ref' }, 'Adjacent receiving fill or open at the terrain boundary.'),
  effect: field({ valueKind: 'ref' }, 'Contact effect identifier for the host.'),
  material: field({ valueKind: 'ref' }, 'Emissive material of the fill.'),
  shape: enumField(
    ['box', 'sweep', 'chamber', 'shaft', 'dome', 'landing'],
    'Bounded shape. Defaults to a box.',
  ),
  axis_x: controls('X coordinates from the domain centre.', -65536, 65536),
  axis_z: controls('Z coordinates from the domain centre.', -65536, 65536),
  width: controls('Sweep radius.', 1, 65536),
  floor: controls('Elevation of the route floor.', -16383, 16383),
  headroom: controls('Height of the cut above the floor.', 1, 32767),
  depth: controls('Incision from the rim to the floor.', 0, 32767),
  bank: field(
    { valueKind: 'numberList', units: PLAIN, min: 0, max: 1, needs: ['depth'] },
    'Fraction of the radius occupied by the bank.',
  ),
  falloff: field(
    {
      valueKind: 'numberList',
      units: PLAIN,
      min: 0,
      minExclusive: true,
      max: 16,
      needs: ['bank'],
    },
    'Exponent of the bank profile.',
  ),
  fade: field(
    {
      valueKind: 'dist',
      units: ['block'],
      min: 1,
      max: 65536,
      needs: ['depth'],
    },
    'Distance over which the incision tapers at both ends.',
  ),
  lining: field(
    { valueKind: 'height', units: ['block'], min: 0.5, max: 16383 },
    'Thickness of the solid shell outside a sweep.',
  ),
  low: field(
    { valueKind: 'coord3', units: ['block'], required: true },
    'Inclusive lower corner in terrain blocks.',
  ),
  high: field(
    { valueKind: 'coord3', units: ['block'], required: true },
    'Exclusive upper corner in terrain blocks.',
  ),
  noise: field(
    { valueKind: 'height', units: ['block'], min: 0, max: 16384, needs: ['period'] },
    'Amplitude of signed three-dimensional noise in blocks.',
  ),
  period: field(
    { valueKind: 'dist', units: ['block'], min: 1, max: 1024, needs: ['noise'] },
    'Noise lattice spacing in whole blocks.',
  ),
});

/** The lens block of a preview; its values are checked like every `camera` block. */
export const WORLD_LENS_TABLE: Readonly<Record<string, WorldFieldSpec>> = deepFreeze({
  preset: { valueKind: 'ref', help: 'A camera preset by its name, such as natural_eye.' },
  fov: lensNumber('Field of view in degrees, 15 to 110.'),
  focus: enumField(CAMERA_FOCUS_MODES, 'What the lens focuses on.'),
  distance: lensNumber('Focus distance.'),
  ev_compensation: lensNumber('Exposure in stops above or below the look.'),
});

type Table = typeof WORLD_FIELD_TABLE;
export type WorldBlockKind = keyof Table;
export type WorldNamedBlockKind = Exclude<WorldBlockKind, 'world'>;

type FieldValueType<F> = F extends {
  readonly valueKind: 'int' | 'number' | 'length' | 'height' | 'dist';
}
  ? number
  : F extends { readonly valueKind: 'numberList' }
    ? readonly number[]
    : F extends { readonly valueKind: 'size2' | 'coord2' | 'range' }
      ? readonly [number, number]
      : F extends { readonly valueKind: 'coord3' }
        ? readonly [number, number, number]
        : F extends {
              readonly valueKind: 'enum';
              readonly enumValues: readonly (infer E extends string)[];
            }
          ? E
          : F extends { readonly valueKind: 'refList' }
            ? readonly string[]
            : F extends { readonly valueKind: 'refOrList' }
              ? readonly WorldResolvedRef[]
              : F extends {
                    readonly valueKind: 'ref';
                    readonly packRefs: readonly [string, ...string[]];
                  }
                ? WorldResolvedRef
                : F extends { readonly valueKind: 'ref' }
                  ? string
                  : never;

type IsRequired<F> = F extends { readonly required: true }
  ? true
  : F extends { readonly defaultText: string }
    ? true
    : false;

type Fields<T> = {
  readonly [P in keyof T as IsRequired<T[P]> extends true ? P : never]: FieldValueType<T[P]>;
} & {
  readonly [P in keyof T as IsRequired<T[P]> extends true ? never : P]?: FieldValueType<T[P]>;
};

export type WorldBlockFields<K extends WorldBlockKind> = Fields<Table[K]>;
interface SweepPoint {
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly floor: number;
  readonly clearance: number;
  readonly depth: number;
  readonly bank: number;
  readonly exponent: number;
  readonly length: number;
}

interface SweepEdge {
  readonly id: string;
  readonly a: SweepPoint;
  readonly b: SweepPoint;
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}

export type TerrainVolume = Fields<typeof WORLD_VOLUME_TABLE> & {
  readonly sweep?: {
    readonly edges: readonly SweepEdge[];
    readonly length: number;
  };
  readonly name: string;
  readonly span: SourceSpan;
};

export type WorldBlockIntent<K extends WorldNamedBlockKind> = WorldBlockFields<K> & {
  readonly name: string;
  readonly symbol: string;
  readonly span: SourceSpan;
} & (K extends 'terrain'
    ? {
        readonly rivers?: readonly (Fields<typeof WORLD_RIVER_TABLE> & {
          readonly name: string;
          readonly span: SourceSpan;
          readonly fieldSpans: readonly SourceSpan[];
        })[];
        readonly volumes?: readonly TerrainVolume[];
        readonly ring?: ReturnType<typeof closedRing>;
      }
    : {});

type Cover = Fields<typeof WORLD_COVER_TABLE> & {
  readonly span: SourceSpan;
  readonly ring?: ReturnType<typeof closedRing>;
  readonly exclude?: ReturnType<typeof closedRing>;
};
export type WorldIntent = Omit<WorldBlockFields<'world'>, 'water'> & {
  /** The water module that the world names, and the field that names it. */
  readonly water?: { readonly path: string; readonly span: SourceSpan };
  readonly covers?: readonly Cover[];
  /** Named views for capture. They are no part of the plan; see `worldGeometrySource`. */
  readonly previews: readonly RawDeclaredPreview[];
  readonly name: string;
  readonly symbol: string;
  readonly sourcePath: string;
  readonly blocksPerTile: number;
  readonly imports: readonly WorldImportSpec[];
  readonly span: SourceSpan;
} & {
  readonly [
    K in Exclude<WorldNamedBlockKind, 'preview'> as `${K}s`
  ]: readonly WorldBlockIntent<K>[];
};

export const WORLD_BLOCK_KINDS: readonly WorldNamedBlockKind[] = deepFreeze(
  (Object.keys(WORLD_FIELD_TABLE) as WorldBlockKind[]).filter(
    (kind): kind is WorldNamedBlockKind => kind !== 'world',
  ),
);

export const fieldsForBlock = (kind: WorldBlockKind): Readonly<Record<string, WorldFieldSpec>> =>
  WORLD_FIELD_TABLE[kind];

export interface BlockRuleCtx {
  readonly kind: WorldBlockKind;
  readonly name: string;
  readonly fields: Readonly<Record<string, ParsedWorldField>>;
  readonly resolved: Readonly<Record<string, unknown>>;
  readonly bySymbol: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  readonly span: SourceSpan;
  readonly fail: DiagSink;
}

export interface WorldBlockRule {
  readonly kind: WorldBlockKind;
  readonly help: string;
  readonly check: (ctx: BlockRuleCtx) => void;
}

const atNeedsFrame = (
  kind: 'terrain' | 'zone' | 'plaza',
  defaultFrame: string,
  exampleAt: string,
): WorldBlockRule => ({
  kind,
  help: `Set at and frame together so the ${kind} origin has an explicit coordinate space.`,
  check: ({ name, fields, fail }) => {
    const [hasAt, hasFrame] = [Object.hasOwn(fields, 'at'), Object.hasOwn(fields, 'frame')];
    if (hasAt && !hasFrame) {
      const msg = `${kind} "${name}" sets at, but frame is missing.`;
      const hint = `Add frame = ${defaultFrame}; inside ${kind} "${name}".`;
      fail('world.missing-frame', msg, fields.at!.span, hint);
    } else if (!hasAt && hasFrame) {
      const msg = `${kind} "${name}" sets frame, but at is missing.`;
      fail(
        'world.orphan-frame',
        msg,
        fields.frame!.span,
        `Add at = ${exampleAt}; or remove frame.`,
      );
    }
  },
});

const blockDividesTile: WorldBlockRule = {
  kind: 'world',
  help: 'Each side of a 64m tile must fit a whole number of 16-block bricks. Use a block size such as 0.5m, 1m, 2m or 4m.',
  check: ({ fields, resolved, fail }) => {
    const blockMm = resolved.block;
    if (typeof blockMm !== 'number' || validWorldBlock(blockMm)) return;
    const msg = `A 64m tile cannot fit whole 16-block bricks with ${blockMm / 1000}m blocks.`;
    fail(
      'world.invalid-block-size',
      msg,
      fields.block!.span,
      'Use a block size such as 1m, 2m or 4m.',
    );
  },
};

const centralNeedsLargeZone: WorldBlockRule = {
  kind: 'path',
  help: 'Paths with rank central are allowed only in medium or large zones.',
  check: ({ name, fields, resolved, bySymbol, fail }) => {
    if (resolved.rank !== 'central' || typeof resolved.in !== 'string') return;
    const zone = bySymbol.get(resolved.in);
    if (zone?.scale !== 'small') return;
    const zoneName = typeof zone.name === 'string' ? zone.name : resolved.in;
    const msg = `Path "${name}" has rank central, but zone "${zoneName}" is small.`;
    fail('world.illegal-rank', msg, fields.rank!.span, 'Use rank = local; or scale = medium;.');
  },
};

function invalidAnchor(
  { owner, join, mount, at, search, support }: Readonly<Record<string, unknown>>,
  explicitSupport: boolean,
) {
  if (join) return !!at || explicitSupport;
  if (mount === 'floating') return !!(owner || search || explicitSupport);
  return support !== 'land' && (!!owner || (mount ?? 'floor') !== 'floor');
}

const zoneStates = (
  kind: 'place' | 'path' | 'plaza',
  keys: readonly string[],
  help: string,
): WorldBlockRule => ({
  kind,
  help,
  check: ({ name, fields, resolved, bySymbol, fail }) => {
    if (kind === 'place' && (resolved.at || resolved.join)) {
      if (
        resolved.count !== 1 ||
        !Array.isArray(resolved.use) ||
        resolved.use.length !== 1 ||
        resolved.front ||
        invalidAnchor(resolved, !!fields.support)
      )
        fail(
          'world.invalid-placement',
          `Place "${name}" needs one structure without a frontage at a fixed origin.`,
          (fields.at ?? fields.join)!.span,
          'Use one structure and one anchoring mode. Floating takes no support, owner or search.',
        );
      return;
    }
    if (kind === 'place' && resolved.clearance !== undefined)
      fail(
        'world.invalid-placement',
        'Clearance needs a fixed placement or join.',
        fields.clearance!.span,
        'Set at or join.',
      );
    const zone = typeof resolved.in === 'string' ? bySymbol.get(resolved.in) : undefined;
    if (!zone) return;
    for (const key of keys) {
      if (zone[key] !== undefined) continue;
      const msg = `The ${kind} "${name}" stands in a zone that states no ${key}.`;
      fail('world.missing-field', msg, fields.in!.span, `Add ${key} to the zone.`);
    }
  },
});

const civicStandsInItsZone: WorldBlockRule = {
  kind: 'zone',
  help: 'civic names a plaza of the zone itself.',
  check: ({ name, fields, resolved, bySymbol, fail }) => {
    if (typeof resolved.civic !== 'string') return;
    if (bySymbol.get(resolved.civic)?.in === resolved.symbol) return;
    const msg = `Zone "${name}" names a civic plaza that stands in another zone.`;
    fail('world.foreign-civic', msg, fields.civic!.span, 'Name a plaza of this zone.');
  },
};

const sideNamesAPath: WorldBlockRule = {
  kind: 'place',
  help: 'side is a side of a path: it needs front = a path.',
  check: ({ name, fields, resolved, bySymbol, fail }) => {
    if (resolved.side === undefined) return;
    const front = typeof resolved.front === 'string' ? bySymbol.get(resolved.front) : undefined;
    // Only a path states a street class.
    if (front?.street !== undefined) return;
    const msg = `Place "${name}" sets side, but its front is no path.`;
    fail('world.side-without-path', msg, fields.side!.span, 'Add front = <path>; or remove side.');
  },
};

const flyerHasNoSupport: WorldBlockRule = {
  kind: 'populate',
  help: 'An actor with flight_clearance flies: leave support out.',
  check: ({ name, fields, resolved, fail }) => {
    const use = resolved.use as WorldResolvedRef | undefined;
    if (use?.flightClearanceTicks === undefined || !Object.hasOwn(fields, 'support')) return;
    const msg = `Populate "${name}" sets support, but "${use.id}" flies.`;
    fail('world.support-on-flyer', msg, fields.support!.span, 'Remove support; a flyer has none.');
  },
};

const previewLooksSomewhere: WorldBlockRule = {
  kind: 'preview',
  help: 'at and target come together and are two different points.',
  check: ({ name, fields, resolved, fail }) => {
    const { at, target } = resolved as {
      at?: readonly number[];
      target?: readonly number[];
    };
    if (!at || !target || at.some((value, index) => value !== target[index])) return;
    const msg = `Preview "${name}" looks from the point that it looks at.`;
    fail('world.view-without-direction', msg, fields.target!.span, 'Move at or target.');
  },
};

const populateTargets: WorldBlockRule = {
  kind: 'populate',
  help: 'Choose along with exactly one of spacing or count, or in with exactly one of density or count.',
  check: ({ name, fields, span, fail }) => {
    const [hasAlong, hasIn, hasSpacing, hasDensity, hasCount] = [
      'along',
      'in',
      'spacing',
      'density',
      'count',
    ].map((key) => Object.hasOwn(fields, key));
    const report = (code: string, reason: string, hint: string) =>
      fail(code, `Populate "${name}" ${reason}`, span, hint);
    if (hasAlong === hasIn) {
      const reason = hasAlong ? 'sets both along and in.' : 'is missing a target.';
      report(
        'world.invalid-populate',
        reason,
        'Use along = spine; spacing = 12b; or in = core; count = 4;.',
      );
    } else if (hasAlong) {
      if (!hasSpacing && !hasCount)
        report(
          'world.missing-field',
          'uses along without spacing or count.',
          'Add spacing = 12b; or count = 4;.',
        );
      if (hasDensity || (hasSpacing && hasCount))
        report(
          'world.invalid-populate',
          'uses along with density, or with both spacing and count.',
          'Keep either spacing = 12b; or count = 4;.',
        );
    } else {
      if (hasSpacing)
        report(
          'world.invalid-populate',
          'uses in, which forbids spacing.',
          'Remove spacing; use density or count.',
        );
      if (hasDensity === hasCount) {
        const reason = hasDensity
          ? 'uses in with both density and count.'
          : 'uses in without density or count.';
        const hint = hasDensity
          ? 'Keep either density = 0.2; or count = 4;.'
          : 'Add density = 0.2; or count = 4;.';
        report(hasDensity ? 'world.invalid-populate' : 'world.missing-field', reason, hint);
      }
    }
  },
};

/** Cross-field rules checked after per-field parsing and resolution. */
export const WORLD_BLOCK_RULES: readonly WorldBlockRule[] = deepFreeze([
  blockDividesTile,
  atNeedsFrame('terrain', 'world', '(0m, 0m, 0m)'),
  atNeedsFrame('zone', 'terrain', '(0b, 0b)'),
  atNeedsFrame('plaza', 'zone', '(0b, 0b)'),
  centralNeedsLargeZone,
  zoneStates(
    'place',
    ['walk_width', 'walk_surface'],
    'A zone that places structures states walk_width and walk_surface.',
  ),
  zoneStates('path', ['loops'], 'A zone with paths states loops.'),
  zoneStates('plaza', ['civic'], 'A zone with plazas states civic.'),
  civicStandsInItsZone,
  sideNamesAPath,
  populateTargets,
  flyerHasNoSupport,
  previewLooksSomewhere,
]);
