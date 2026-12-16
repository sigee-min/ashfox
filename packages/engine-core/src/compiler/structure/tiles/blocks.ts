import type { DoorParts } from './door';
import type { BlockCatalog, BlockRecord } from './catalog';
import { stateKey, type BlockState } from '../../../project/structure/block';

import type { BlockPhysicsFlags } from './passability';
type SurfaceMaterial = NonNullable<
  import('../../surface/surfaceLookup').WorldSurface['value']['contact']
>;

type Definition = BlockRecord['value'];
export type BlockShapeKind = Definition['form'] | 'air';
export interface GridState extends BlockState {
  readonly descriptor: BlockDescriptor;
}
export type BlockRenderLayer = 'opaque' | 'cutout' | 'emissive';
type BlockZoneKind = 'exterior' | 'interior';
type BlockEmissiveKind = 'soul' | 'lantern' | 'hearth' | 'furnace' | 'torch';

/** Closed block semantics: the single authority every structure consumer reads. */
export interface BlockDescriptor extends BlockPhysicsFlags {
  readonly boxes: Definition['boxes'];
  readonly overlay: boolean;
  readonly clinging: boolean;
  readonly masonry: boolean;
  readonly plank: boolean;
  readonly plaster: boolean;
  readonly chimney: boolean;
  readonly lightWall: boolean;
  readonly wallGroup: string | null;
  readonly bark: boolean;
  readonly deadwood: boolean;
  readonly foliage: boolean;
  readonly hanging: boolean;
  readonly keys: readonly string[];
  readonly shape: BlockShapeKind;
  readonly layer: BlockRenderLayer;
  readonly zone: BlockZoneKind;
  readonly solidOpaque: boolean;
  /** Door leaf state. Other shapes have no door leaf. */
  readonly doorParts: DoorParts | null;
  readonly doorOpen: boolean | null;
  readonly furniture: boolean;
  /** Derived: `emissive !== null`. */
  readonly light: boolean;
  readonly emissive: BlockEmissiveKind | null;
  readonly material: SurfaceMaterial;
  readonly interact: ReturnType<typeof interaction>;
  /** Visible structural framing (logs, fences) for facade scoring. */
  readonly framing: boolean;
  /** Glass pane: glazed panes take window mullions and the interior window glow; bars do not. */
  readonly glazed: boolean;
  /** Pillar block: the `axis` state property orients its end (`top`/`bottom`) faces. */
  readonly pillar: boolean;
  readonly top: string;
  readonly bottom: string;
  readonly side: string;
  readonly front: string;
  readonly paneGlow: string;
}

export const AIR = 'air';
const empty: BlockDescriptor = {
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
  material: 'stone',
  interact: null,
  framing: false,
  glazed: false,
  pillar: false,
  top: '',
  bottom: '',
  side: '',
  front: '',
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
};
export const emptyCell: GridState = Object.freeze({ block: AIR, descriptor: Object.freeze(empty) });
const materialOf = (tags: readonly string[]): SurfaceMaterial =>
  tags.find(
    (t): t is SurfaceMaterial => t === 'wood' || t === 'metal' || t === 'glass' || t === 'foliage',
  ) ?? 'stone';
const selectBoxes = (v: Definition, state: BlockState) => {
  const alt =
    v.alternate === 'head'
      ? state.properties?.part === 'head'
      : v.alternate === 'hanging' && state.properties?.hanging === 'true';
  return alt ? v.alternate_boxes : v.boxes;
};
const interaction = (v: Definition) => {
  if (v.interact === 'sleep') return 'bed';
  if (v.interact === 'repair') return 'anvil';
  return v.interact ?? null;
};
const profile = (v: Definition) => {
  if (v.emissive === 'warm') return 'lantern';
  if (v.emissive === 'fire') return 'hearth';
  return v.emissive ?? null;
};
const parts = (v: Definition): DoorParts | null =>
  v.form === 'door'
    ? {
        panel: v.panel ?? v.surface,
        window: v.window ?? v.surface,
        handle: v.handle ?? v.surface,
        trim: v.trim ?? null,
      }
    : null;
const surfaceFaces = (v: Definition, lit: boolean) => ({
  top: v.top ?? v.surface,
  bottom: v.bottom ?? v.surface,
  side: v.surface,
  front: lit ? v.lit_front! : (v.front ?? v.surface),
  paneGlow: v.window ?? v.surface,
});
const descriptorFor = (v: Definition, state: BlockState): BlockDescriptor => {
  const has = (key: string) => v.tags.some((tag) => tag === key);
  const lit = !!v.lit_front && state.properties?.lit === 'true';
  const emissive = lit ? 'furnace' : profile(v);
  const furniture = has('furniture');
  const passable = v.passable || v.climbable;
  const solidOpaque = v.form === 'full' && v.layer !== 'cutout';
  const tread = solidOpaque || v.form === 'stair' || v.form === 'slab';
  return {
    shape: v.form === 'foliage' ? 'full' : v.form,
    layer: lit ? 'emissive' : v.layer,
    zone: has('interior') ? 'interior' : 'exterior',
    solidOpaque,
    keys: v.keys,
    doorParts: parts(v),
    doorOpen: v.form === 'door' ? (state.open ?? false) : null,
    furniture,
    light: !!emissive,
    emissive,
    material: materialOf(v.tags),
    interact: interaction(v),
    framing: has('framing'),
    glazed: has('glazed'),
    pillar: v.pillar,
    ...surfaceFaces(v, lit),
    passable,
    climbable: v.climbable,
    standable: !passable && (v.walkable ?? (!furniture && tread)),
    boxes: selectBoxes(v, state),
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
    hanging: v.alternate === 'hanging',
  };
};

export const resolveGridState = (blocks: BlockCatalog, state: BlockState): GridState => {
  if (state.block === AIR) return emptyCell;
  const record = blocks.get(state.block);
  if (!record)
    throw new Error('Block "' + state.block + '" is not in the structure block catalog.');
  return { ...state, descriptor: descriptorFor(record.value, state) };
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

/** Intern by semantic key. A generated state can precede an explicitly qualified fallback. */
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
