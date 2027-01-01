import { suggestionText } from '@ashfox/internal-contracts';
import { emissionEmits } from '../../project/program/syntax/emission';
import { SourceFailureError, sourceLocation } from '../../project/source/failure';
import type { RecordEntry, RecordRegistry } from '../../project/stdlib/records';
import {
  blockProperties,
  stateKey,
  type BlockId,
  type BlockState,
} from '../../project/structure/block';
import { CLOCKWISE_FACING } from '../../project/structure/facings';
import { StructureInputError, type StructureSourceUnit } from '../../project/structure/contract';
import type { ProfileLayer } from '../../project/structure/interiorDef';
import type { SourceSpan } from '../../project/source/contract';
import type { AssetProfile } from '../assets/contract';
import { tagMatcher } from '../assets/tagQuery';
import {
  surfaceIndex,
  surfaceOf,
  type SurfaceCatalog,
  type WorldSurface,
} from '../surface/surfaceLookup';
import { blockFaces, resolveSurfaces, surfaceBinding } from '../surface/surfaces';
import type {
  ResolvedBlock,
  BlockCatalog,
  BlockDescriptor,
  BlockRecord,
  BuildingTraits,
  DoorParts,
  GridState,
} from './contract';
export type {
  BlockCatalog,
  BlockDescriptor,
  BlockPhysicsFlags,
  BlockRecord,
  BlockRenderLayer,
  BlockShapeKind,
  BuildingTraits,
  DoorParts,
  GridState,
} from './contract';
import { transformCollision, IDENTITY_FRAME } from './ops/transform';
import { rotateBox } from './mesh/shapes';
import { failEval } from './spatial';
import { InteriorContractError, type InteriorProfile } from './interior/contract';
import { readTrimProfiles, type TrimLibrary } from './trim/profile';

export interface StructureCatalog {
  readonly records: RecordRegistry;
  readonly trim: TrimLibrary;
  readonly mood: (id: string) => RecordEntry<'interior_mood'>['value'];
  readonly styles: ReadonlyMap<string, RecordEntry<'structure_style'>>;
  readonly defaultInterior: string | undefined;
  readonly style: (id: string) => RecordEntry<'structure_style'>['value'];
  /** The pack profile of a layer by name; `none` leaves the layer bare. */
  readonly interiorProfile: (
    layer: ProfileLayer,
    name: string,
    source?: { readonly file: string; readonly span: SourceSpan },
  ) => InteriorProfile | undefined;
  readonly vignette: (id: string, file: string) => RecordEntry<'vignette'>['value'];
  readonly supportReach: (
    file: string,
    local: StructureSourceUnit['support'],
  ) => (state: GridState) => number;
  readonly building: (tags: readonly string[]) => BuildingTraits;
  readonly profiles?: ReadonlyMap<string, AssetProfile>;
  readonly surfaces: readonly WorldSurface[];
  readonly blocks: BlockCatalog;
}

type Definition = BlockRecord['value'];

const AIR = 'air';
const EMPTY_DESCRIPTOR: BlockDescriptor = Object.freeze({
  shape: 'air',
  layer: 'opaque',
  zone: 'exterior',
  solidOpaque: false,
  keys: [],
  doorParts: null,
  doorOpen: null,
  furniture: false,
  light: false,
  emissive: null,
  interact: null,
  framing: false,
  glazed: false,
  pillar: false,
  top: '',
  bottom: '',
  side: '',
  front: '',
  capped: false,
  paneGlow: '',
  passable: true,
  climbable: false,
  standable: false,
  boxes: [],
  overlay: false,
  clinging: false,
  foliage: false,
  masonry: false,
  plank: false,
  plaster: false,
  chimney: false,
  lightWall: false,
  wallGroup: null,
  bark: false,
  deadwood: false,
  hanging: false,
});
export const emptyCell: GridState = Object.freeze({
  block: AIR,
  descriptor: EMPTY_DESCRIPTOR,
});

const isHanging = (v: Definition, state: BlockState) =>
  v.alternate === 'hanging' && state.properties?.hanging === 'true';

/** Returns `state` with `hanging = 'true'` when its catalog block declares a hanging alternate. */
export const hangingLightState = (blocks: BlockCatalog, state: BlockState): BlockState =>
  blocks.get(state.block)?.value.alternate === 'hanging'
    ? { ...state, properties: { hanging: 'true' } }
    : state;

const selectBoxes = (v: Definition, state: BlockState) => {
  const alt = v.alternate === 'head' ? state.properties?.part === 'head' : isHanging(v, state);
  return alt ? v.alternate_boxes : v.boxes;
};

const interaction = (v: Definition) =>
  v.interact === 'sleep' ? 'bed' : v.interact === 'repair' ? 'anvil' : (v.interact ?? null);

const doorPartsOf = (v: Definition): DoorParts | null =>
  v.form === 'door'
    ? {
        panel: v.panel ?? v.surface,
        window: v.window ?? v.surface,
        handle: v.handle ?? v.surface,
        trim: v.trim ?? null,
      }
    : null;

const FULL_BODY: NonNullable<BlockDescriptor['collision']> = [
  { from: [0, 0, 0], to: [16, 16, 16] },
];

// A floor-standing cabinet fills a cell for movement and light even when
// its front is recessed. Tables have an open centre at floor level.
const furnitureBody = (
  boxes: Definition['boxes'],
  state: BlockState,
  interaction: Definition['interact'],
): BlockDescriptor['collision'] => {
  const floor = boxes.filter((b) => b.from[1] === 0);
  const facing = state.facing ?? 'north';
  const rotate = ({ from, to }: NonNullable<BlockDescriptor['collision']>[number]) =>
    rotateBox({ from, to }, facing);
  const spans = ([0, 1, 2] as const).every(
    (axis) => boxes.some((b) => b.from[axis] === 0) && boxes.some((b) => b.to[axis] === 16),
  );
  if (spans && floor.some((b) => b.from[0] < 8 && b.to[0] > 8 && b.from[2] < 8 && b.to[2] > 8))
    return FULL_BODY;
  if (interaction === 'sleep' && floor.length === 2) {
    const post = floor[0]!;
    const height = Math.max(...boxes.map((b) => b.to[1]));
    const deck = Math.min(...boxes.filter((b) => b.role === 'top').map((b) => b.to[1]));
    if (deck > 0 && deck < height)
      return [
        { from: [0, 0, 0], to: [16, deck, 16] },
        rotate({ from: [0, deck, post.from[2]], to: [16, height, post.to[2]] }),
      ];
  }
  if (interaction === 'workstation' && floor.length === 4)
    return [...floor, ...boxes.filter((b) => b.role === 'top')].map(rotate);
  if (interaction === 'repair' && floor.length === 1) {
    const { from, to } = floor[0]!;
    return [rotate({ from: [from[0], 0, 0], to: [to[0], 16, 16] })];
  }
  return undefined;
};

const descriptorFor = (
  { value: v, contact, boundary, litEmission, faces }: ResolvedBlock,
  state: BlockState,
): BlockDescriptor => {
  const has = (key: string) => v.tags.includes(key);
  const lit = !!v.lit_front && state.properties?.lit === 'true';
  const emissive = (lit ? litEmission : v.emissive) ?? null;
  const furniture = has('furniture');
  const passable = v.passable || v.climbable;
  const boxes = selectBoxes(v, state);
  const body =
    furniture && !passable && v.form === 'boxes'
      ? furnitureBody(boxes, state, v.interact)
      : undefined;
  const solidOpaque = (v.form === 'full' || body === FULL_BODY) && v.layer !== 'cutout';
  const tread = solidOpaque || v.form === 'stair' || v.form === 'slab';
  return {
    shape: v.form === 'foliage' ? 'full' : v.form,
    layer: lit ? 'emissive' : v.layer,
    zone: has('interior') ? 'interior' : 'exterior',
    solidOpaque,
    keys: v.keys,
    doorParts: doorPartsOf(v),
    doorOpen: v.form === 'door' ? (state.open ?? false) : null,
    furniture,
    light: emissionEmits(emissive),
    emissive,
    material: contact,
    boundary,
    interact: interaction(v),
    framing: has('framing'),
    glazed: has('glazed'),
    pillar: v.pillar,
    top: faces.top,
    bottom: faces.bottom,
    side: faces.side,
    front: lit ? v.lit_front! : (v.front ?? faces.side),
    capped: faces.under !== undefined,
    paneGlow: v.window ?? v.surface,
    passable,
    collision: state.collision ?? body,
    climbable: !state.collision && v.climbable,
    standable: state.collision
      ? state.collision.some((b) => b.to[1] === 16)
      : !passable && (v.walkable ?? (!furniture && tread)),
    boxes,
    overlay: has('overlay'),
    clinging: has('clinging'),
    foliage: v.form === 'foliage',
    masonry: has('masonry'),
    plank: has('plank'),
    plaster: has('plaster'),
    chimney: has('chimney'),
    lightWall: has('light_wall'),
    wallGroup: v.tags.find((t) => t.startsWith('group_'))?.slice(6) ?? null,
    bark: has('bark'),
    deadwood: has('deadwood'),
    hanging: isHanging(v, state),
  };
};

export const resolveGridState = (blocks: BlockCatalog, state: BlockState): GridState => {
  if (state.block === AIR) return emptyCell;
  const record = blocks.get(state.block);
  if (!record)
    throw new Error('Block "' + state.block + '" is not in the structure block catalog.');
  const resolved = state.mountCollision
    ? {
        ...state,
        collision: transformCollision(
          state.mountCollision,
          {
            ...IDENTITY_FRAME,
            rotate: (90 *
              CLOCKWISE_FACING.indexOf(
                state.facing ?? 'north',
              )) as import('../../project/structure/contract').BlockRotation,
          },
          0,
        ),
      }
    : state;
  return { ...resolved, descriptor: descriptorFor(record, resolved) };
};

export const describeBlockState = (state: GridState) => state.descriptor;

export const inheritableKeys = (desc: BlockDescriptor): readonly string[] => {
  if (desc.pillar) return ['axis'];
  if (desc.interact === 'furnace') return ['facing', 'lit'];
  if (desc.shape === 'slab' && !desc.furniture) return ['type', 'waterlogged'];
  return desc.keys;
};

export const isInteriorVoxelDescriptor = (desc: BlockDescriptor) =>
  desc.furniture || desc.overlay || (desc.zone === 'interior' && desc.shape !== 'trapdoor');

export const isGlazedPane = (desc: BlockDescriptor) => desc.shape === 'pane' && desc.glazed;

export const internGridState = (
  blocks: BlockCatalog,
  states: GridState[],
  indices: Map<string, number>,
  state: BlockState,
): number => {
  const key = stateKey(state);
  const existing = indices.get(key);
  if (existing !== undefined) {
    const current = states[existing]!;
    if (existing !== 0 && state.sourceNamespace && !current.sourceNamespace)
      states[existing] = { ...current, sourceNamespace: state.sourceNamespace };
    return existing;
  }
  const index = states.length;
  states.push(resolveGridState(blocks, state));
  indices.set(key, index);
  return index;
};

const validateBlockRecord = ({ file, id, value }: BlockRecord) => {
  const fail = (message: string): never => {
    throw new SourceFailureError([{ file, code: 'block.invalid', message: id + ' ' + message }]);
  };
  if (id === 'air') fail('is reserved.');
  if ((value.form === 'boxes') !== value.boxes.length > 0)
    fail('requires a non-empty box list exactly for form boxes.');
  if (
    Boolean(value.alternate) !== Boolean(value.alternate_boxes.length) ||
    (value.alternate && value.form !== 'boxes')
  )
    fail('needs matching alternate boxes and selector.');
  for (const box of [...value.boxes, ...value.alternate_boxes]) {
    if (box.from.some((n, i) => n < 0 || n >= box.to[i]! || box.to[i]! > 16))
      fail('has an invalid box extent.');
    if (box.trim && box.surface) fail('cannot override both trim and surface.');
  }
};

const validateVignette = ({ file, id, value }: RecordEntry<'vignette'>) => {
  const names = new Set<string>();
  if (!value.parts.length)
    throw new SourceFailureError([
      { file, code: 'vignette.invalid', message: id + ' needs parts.' },
    ]);
  for (const part of value.parts) {
    if (
      names.has(part.name) ||
      Boolean(part.role) === Boolean(part.surface) ||
      (part.tint && part.glow) ||
      part.from.some((n, i) => n >= part.to[i]!)
    )
      throw new SourceFailureError([
        {
          file,
          code: 'vignette.invalid',
          message: id + ' invalid part ' + part.name,
        },
      ]);
    names.add(part.name);
  }
};

const supportReach = (records: RecordRegistry): StructureCatalog['supportReach'] => {
  type Rule = RecordEntry<'support_rule'>;
  const rules = new Map<Rule['value']['contact'], Rule>();
  for (const rule of records.all('support_rule')) {
    const { contact: id, reach } = rule.value;
    const contact =
      id &&
      records.binding(records.get('contact_profile', { file: rule.file, span: rule.span, id }));
    const previous = rules.get(contact);
    if (!previous) rules.set(contact, rule);
    else if (previous.value.reach !== reach)
      throw new SourceFailureError([
        {
          code: 'structure.conflicting-support-reach',
          file: rule.file,
          location: sourceLocation(rule.file, rule.span),
          message: `Conflicting support reaches for ${contact ?? 'default'}: ${previous.file}#${previous.id} (${previous.value.reach}) and ${rule.file}#${rule.id} (${reach}).`,
        },
      ]);
  }
  const fallback = rules.get(undefined)?.value.reach ?? 0;
  return (file, local) => {
    const overrides = new Map<string | undefined, number>();
    for (const { id, span, reach } of local ?? []) {
      const profile = records.find('contact_profile', { file, id });
      if (!profile)
        throw new StructureInputError({
          file,
          span,
          code: 'structure.syntax',
          pointer: 'support',
          expected: 'declared contact profile',
          actual: id,
        });
      overrides.set(records.binding(profile), reach);
    }
    return ({ descriptor: { material } }) =>
      overrides.get(material) ?? rules.get(material)?.value.reach ?? fallback;
  };
};

/** A wall finish stays this close to the inner face, in 1/16 block; deeper forms are volumes. */
const WALL_FINISH_DEPTH = 3;

const standsOut = ({ layer, parts, shallow, corners }: InteriorProfile): boolean => {
  if (layer !== 'baseboard' && layer !== 'wainscot' && layer !== 'molding') return false;
  const deep = (ends: readonly number[]) => ends.some((v) => v < 0 || v > WALL_FINISH_DEPTH);
  return (
    [...parts, ...shallow].some((p) => deep(p.v) || p.v_at.some(Boolean) || p.every[1] > 0) ||
    corners.some((p) => deep(p.u) || deep(p.v))
  );
};

const validateProfile = ({ file, id, value: p }: RecordEntry<'interior_profile'>) => {
  const { layer, form } = p;
  const invalid = (fields: string) => {
    throw new SourceFailureError([
      { file, code: 'structure.invalid-profile', message: id + ' (' + layer + '): ' + fields },
    ]);
  };
  if (layer !== 'alcove' && (p.shallow.length || p.depth || p.sill))
    invalid('Only alcoves accept shallow, depth or sill.');
  if (p.depth && (p.depth[0] < 0 || p.depth[1] < p.depth[0]))
    invalid('Expected an ordered, nonnegative depth range.');
  if (p.corners.length && layer !== 'baseboard') invalid('Only baseboards accept corners.');
  if (p.open && layer !== 'ceiling') invalid('Only ceilings can be open.');
  if (layer === 'drapery' && p.parts.length) invalid('Drapery uses form instead of parts.');
  if (layer !== 'drapery' && (form || p.surface || p.accent))
    invalid('Only drapery accepts form, surface or accent.');
  if (p.accent && form !== 'cable' && form !== 'pipe')
    invalid('Only cable and pipe accept accent.');
  if (p.block && !['alcove', 'partition', 'railing'].includes(layer))
    invalid('Only alcoves, partitions and railings accept block.');
};

const interiorProfiles = (records: RecordRegistry): StructureCatalog['interiorProfile'] => {
  return (layer, name, source) => {
    const record = records.find('interior_profile', { file: source?.file ?? '', id: name });
    const found =
      record?.value.layer === layer
        ? Object.freeze({ ...record.value, name: record.id })
        : undefined;
    if (found && !standsOut(found)) return found;
    if (name === 'none') return undefined;
    const names = records
      .all('interior_profile')
      .filter((p) => p.value.layer === layer)
      .map((p) => p.id);
    const expected = found
      ? `parts within ${WALL_FINISH_DEPTH}/16 of the wall face`
      : names.join(' | ');
    const detail = { pointer: layer, expected, actual: name };
    if (source)
      throw new StructureInputError({ ...source, ...detail, code: 'structure.invalid-profile' });
    throw new InteriorContractError(detail);
  };
};

const interiorStyles = (records: RecordRegistry) => {
  const styles = new Map<string, RecordEntry<'structure_style'>>();
  const moods = new Map(
    records.all('interior_mood').map((row) => [records.binding(row), row.value]),
  );
  let defaultInterior: string | undefined;
  for (const record of records.all('structure_style')) {
    const { file, value, span } = record;
    const key = value.architecture;
    if (styles.has(key) || (value.default_interior && defaultInterior))
      throw new SourceFailureError([
        {
          file,
          code: 'style.duplicate',
          message: 'Duplicate architecture or default ' + key,
        },
      ]);
    records.get('interior_mood', { id: value.mood, file, span });
    if (value.default_interior) defaultInterior = key;
    styles.set(key, record);
  }
  const roomProfiles = Object.fromEntries(
    [...styles].map(([id, style]) => [id, style.value.trim_profile]),
  );
  const trim = readTrimProfiles(
    records,
    defaultInterior && roomProfiles[defaultInterior],
    Object.freeze(roomProfiles),
  );
  for (const { value, file } of records.all('structure_style')) {
    if (!Object.hasOwn(trim.profiles, value.trim_profile))
      throw new SourceFailureError([
        {
          file,
          code: 'style.unknown-trim',
          message: 'Unknown trim profile ' + value.trim_profile,
        },
      ]);
  }
  return {
    trim,
    styles,
    defaultInterior,
    mood: (id: string) => moods.get(id)!,
    style(id: string) {
      const record = styles.get(id);
      if (!record)
        throw new SourceFailureError([
          {
            file: id,
            code: 'style.unknown',
            message: 'Unknown architecture ' + id,
          },
        ]);
      return record.value;
    },
  };
};

type RoleSource = BlockCatalog | readonly BlockRecord[];
const roleIndex = new WeakMap<RoleSource, ReadonlyMap<string, BlockRecord>>();
const indexDefaults = (blocks: RoleSource) => {
  const roles = new Map<string, BlockRecord>();
  for (const record of blocks.values()) {
    for (const role of record.value.defaults) {
      if (roles.has(role))
        throw new SourceFailureError([
          {
            file: record.file,
            code: 'block.invalid',
            message: 'Duplicate block default ' + role,
          },
        ]);
      roles.set(role, record);
    }
  }
  roleIndex.set(blocks, roles);
  return roles;
};

export const blockForRole = (blocks: RoleSource, role: string): BlockRecord => {
  const record = (roleIndex.get(blocks) ?? indexDefaults(blocks)).get(role);
  if (!record) throw new Error('Missing default block for ' + role);
  return record;
};

export const defaultBlock = (blocks: BlockCatalog, role: string): BlockState => ({
  block: blockForRole(blocks, role).id,
});

export const BLOCK_FACE_FIELDS = [
  'top',
  'bottom',
  'front',
  'lit_front',
  'panel',
  'window',
  'handle',
  'trim',
] as const;

const bindBlockFaces = (records: RecordRegistry, record: BlockRecord) => {
  const { value } = record;
  const bind = (id: string) => surfaceBinding(records, record, id);
  const boxes = (parts: Definition['boxes']) =>
    parts.map((part) => (part.surface ? { ...part, surface: bind(part.surface) } : part));
  const bound = {
    ...value,
    surface: bind(value.surface),
    boxes: boxes(value.boxes),
    alternate_boxes: boxes(value.alternate_boxes),
  };
  for (const field of BLOCK_FACE_FIELDS) {
    const id = value[field];
    if (id) bound[field] = bind(id);
  }
  return bound;
};

export const resolveStructureCatalog = (records: RecordRegistry): StructureCatalog => {
  const surfaces = resolveSurfaces(records);
  const blocks = new Map<BlockId, ResolvedBlock>();
  for (const record of records.all('block')) {
    validateBlockRecord(record);
    const { file, value } = record;
    const id = value.palette_key ?? records.binding(record);
    if (id === 'air' || blocks.has(id))
      throw new SourceFailureError([
        {
          file,
          code: 'block.invalid',
          message: 'Duplicate or reserved block ' + id,
        },
      ]);
    const bound = bindBlockFaces(records, record);
    const catalog = { id: file, surfaces };
    const { value: surface, boundary } = surfaceOf(catalog, bound.surface);
    if (!surface.contact)
      throw new SourceFailureError([
        { file, code: 'block.invalid', message: id + ' needs a surface with contact.' },
      ]);
    const emissive = value.emissive ?? surface.emissive;
    const litEmission = bound.lit_front
      ? (value.emissive ?? surfaceOf(catalog, bound.lit_front).value.emissive)
      : undefined;
    blocks.set(id, {
      ...record,
      id,
      contact: surface.contact,
      boundary,
      litEmission,
      faces: blockFaces(catalog, bound),
      value: { ...bound, emissive },
    });
  }
  indexDefaults(blocks);
  for (const entry of records.all('interior_profile')) validateProfile(entry);
  for (const entry of records.all('vignette')) validateVignette(entry);
  const rules = records
    .all('structure_audit')
    .map(({ value }) => ({
      value,
      match: tagMatcher(value.query),
      specificity:
        value.query.all.length + value.query.none.length + Number(value.query.any.length > 0),
    }))
    .sort((a, b) => b.specificity - a.specificity);
  return {
    records,
    surfaces,
    blocks,
    ...interiorStyles(records),
    interiorProfile: interiorProfiles(records),
    supportReach: supportReach(records),
    vignette: (id, file) => records.get('vignette', { id, file }).value,
    building(tags) {
      const policy = rules.find((rule) => rule.match(tags))?.value;
      return { tags, ...(policy ? { policy } : {}) };
    },
  };
};

const BOOL_VALUES = ['true', 'false'];
const PROPERTY_VALUES: Readonly<Record<string, readonly string[]>> = {
  axis: ['x', 'y', 'z'],
  hinge: ['left', 'right'],
  part: ['foot', 'head'],
  shape: ['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right'],
  open: BOOL_VALUES,
  powered: BOOL_VALUES,
  waterlogged: BOOL_VALUES,
  hanging: BOOL_VALUES,
  occupied: BOOL_VALUES,
  signal_fire: BOOL_VALUES,
  lit: BOOL_VALUES,
  up: BOOL_VALUES,
  persistent: BOOL_VALUES,
  rotation: Array.from({ length: 16 }, (_, i) => String(i)),
  distance: ['1', '2', '3', '4', '5', '6', '7'],
};

const propertyChoices = (desc: BlockDescriptor, key: string) => {
  switch (key) {
    case 'half':
      return desc.shape === 'door' ? ['lower', 'upper'] : ['top', 'bottom'];
    case 'type':
      return desc.shape === 'slab' ? ['top', 'bottom', 'double'] : ['single', 'left', 'right'];
    case 'facing':
      return desc.shape === 'full' && desc.keys.includes('open')
        ? [...CLOCKWISE_FACING, 'up', 'down']
        : CLOCKWISE_FACING;
    case 'north':
    case 'east':
    case 'west':
    case 'south':
      return desc.shape === 'wall' ? ['none', 'low', 'tall'] : BOOL_VALUES;
    default:
      return Object.hasOwn(PROPERTY_VALUES, key) ? PROPERTY_VALUES[key] : undefined;
  }
};

export const assertCatalogBlock = (blocks: BlockCatalog, file: string, state: BlockState): void => {
  const name = state.block;
  if (name !== 'air' && !blocks.has(name))
    return failEval(
      file,
      'structure.unknown-block',
      `Block "${name}" is not in the structure block catalog.${suggestionText(name, blocks.keys(), 6)}`,
    );
  const properties = Object.entries(blockProperties(state));
  if (!properties.length) return;
  const desc = resolveGridState(blocks, state).descriptor;
  const keys = desc.foliage ? ['persistent', 'distance', 'waterlogged'] : inheritableKeys(desc);
  for (const [key, value] of properties) {
    const allowed = propertyChoices(desc, key);
    if (!keys.includes(key) || (allowed && !allowed.includes(value)))
      failEval(
        file,
        'structure.invalid-block',
        `Invalid ${key} = ${value} for ${name}. Accepted fields: ${keys.join(', ') || 'none'}.`,
      );
  }
};

const knownTileIds = (catalog: SurfaceCatalog) =>
  catalog.surfaces.flatMap((r) => (r.value.finish ? r.value.tiles : []));

const isKnownTile = (catalog: SurfaceCatalog, tile: string) =>
  !!surfaceIndex(catalog).get(tile)?.value.finish;

export const tileContact = (catalog: SurfaceCatalog, tile: string) => {
  const value = surfaceIndex(catalog).get(tile)?.value;
  if (!value?.finish || !value.contact || !value.relief_pattern)
    throw new Error('Structure tile "' + tile + '" has no semantics entry.');
  return value.contact;
};

export const assertCatalogTile = (
  surfaces: StructureCatalog['surfaces'],
  file: string,
  tileId: string,
): void => {
  const catalog = { surfaces, id: file };
  if (isKnownTile(catalog, tileId)) return;
  failEval(
    file,
    'structure.unknown-tile',
    `Tile "${tileId}" is not in the structure tile catalog.${suggestionText(tileId, knownTileIds(catalog), 4)}`,
  );
};

export { packCellKey, packVoxelKey, voxelBoundsError } from './spatial';
