import { hash3d } from '../../math/noise';
import { previewCameraAliases } from '../../project/directory/previewDecl';
import {
  AIR_STATE,
  reflectState,
  stateKey,
  stateLiteral,
  turnState,
  type BlockState,
} from '../../project/structure/block';
import {
  computeValidatedStructureVolume,
  MAX_STRUCTURE_OPS,
  STRUCTURE_BOUNDS_EXPECTED,
  StructureInputError,
  type BlockRotation,
  type CardinalFacing,
  type ExprVec2,
  type ExprVec3,
  type IntVec2,
  type IntVec3,
  type MirrorAxis,
  type ResolvedStructureUnit,
  type StructureCanopyOp,
  type StructureLimbOp,
  type StructureOp,
  type StructurePaletteEntry,
  type StructureScalarExpr,
} from '../../project/structure/contract';
import {
  describeScalar,
  evaluateExprVec2,
  evaluateExprVec3,
  evaluateScalarExpr,
  evaluateScalarInt,
} from '../../project/structure/expr';
import { CLOCKWISE_FACING, isCardinal, transformFacing } from '../../project/structure/facings';
import type { InteriorRoomOp } from '../../project/structure/interiorDef';
import { withBlockFacing } from '../../project/structure/state';
import { publishReadonly } from '../../readonlyBuffer';
import type { AuthoredCanopyLobe, Vec3Tuple } from './tree/hierarchy';
import type { AuthoredLimbSegment } from './tree/hierarchy';
import type {
  BayGlazingFootprint,
  EvaluatedStructureResult,
  NbtSuspension,
  StructureCustomPlacement,
  StructureFloorMeta,
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
  StructureSocketMeta,
} from './contract';
import { visitRoomInteriorBoxes } from './spatial';
import {
  assertCatalogBlock,
  emptyCell,
  internGridState,
  packVoxelKey,
  resolveGridState,
  voxelBoundsError,
  type GridState,
  type StructureCatalog,
} from './tiles';
import { applyWeatheringRules } from './weather';

// --- Frame transforms ---

export interface FrameTransform {
  readonly offset: IntVec3;
  readonly rotate: BlockRotation;
  readonly mirrorX: boolean;
}

export const IDENTITY_FRAME: FrameTransform = { offset: [0, 0, 0], rotate: 0, mirrorX: false };

const applyFrameScalars = (
  x: number,
  y: number,
  z: number,
  frame: FrameTransform,
  offset = frame.offset,
): IntVec3 => {
  const mx = frame.mirrorX ? -x : x;
  const [ox, oy, oz] = offset;
  if (frame.rotate === 90) return [-z + ox, y + oy, mx + oz];
  if (frame.rotate === 180) return [-mx + ox, y + oy, -z + oz];
  if (frame.rotate === 270) return [z + ox, y + oy, -mx + oz];
  return [mx + ox, y + oy, z + oz];
};

export const applyLinear = ([x, y, z]: IntVec3, frame: FrameTransform): IntVec3 =>
  applyFrameScalars(x, y, z, frame, IDENTITY_FRAME.offset);

export const applyFrame = (pt: IntVec3, frame: FrameTransform): IntVec3 =>
  applyFrameScalars(pt[0], pt[1], pt[2], frame);

const applyFrameFloat = (
  pt: readonly [number, number, number],
  frame: FrameTransform,
): readonly [number, number, number] => applyFrameScalars(pt[0], pt[1], pt[2], frame);

export const rotatePt = (pt: IntVec3, rotate: BlockRotation): IntVec3 =>
  applyLinear(pt, { ...IDENTITY_FRAME, rotate });

export const transformBlockState = (rawState: BlockState, frame: FrameTransform): BlockState =>
  turnState(frame.mirrorX ? reflectState(rawState, 'x') : rawState, frame.rotate);

const composeFrames = (outer: FrameTransform, inner: FrameTransform): FrameTransform => {
  const rawRotate = outer.mirrorX ? outer.rotate - inner.rotate : outer.rotate + inner.rotate;
  return {
    offset: applyFrame(inner.offset, outer),
    rotate: (((rawRotate % 360) + 360) % 360) as BlockRotation,
    mirrorX: outer.mirrorX !== inner.mirrorX,
  };
};

const stepOffset = (axis: 'x' | 'y' | 'z', delta: number): IntVec3 =>
  axis === 'x' ? [delta, 0, 0] : axis === 'y' ? [0, delta, 0] : [0, 0, delta];

const mirrorFrame = (axis: MirrorAxis, center: number): FrameTransform =>
  axis === 'x'
    ? { offset: [center * 2, 0, 0], rotate: 0, mirrorX: true }
    : { offset: [0, 0, center * 2], rotate: 180, mirrorX: true };

export const transformJetty = (
  jetty: Readonly<Partial<Record<CardinalFacing, number>>> | undefined,
  frame: FrameTransform,
): Readonly<Partial<Record<CardinalFacing, number>>> | undefined => {
  if (!jetty) return undefined;
  const out: Partial<Record<CardinalFacing, number>> = {};
  for (const dir of CLOCKWISE_FACING) {
    const val = jetty[dir];
    if (val !== undefined && val > 0) out[transformFacing(dir, frame)] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

export const transformRoomBounds = (
  rx: number,
  rz: number,
  rw: number,
  rd: number,
  floorY: number,
  floorH: number,
  frame: FrameTransform,
): { readonly from: IntVec3; readonly to: IntVec3 } => {
  const c0 = applyFrame([rx, 0, rz], frame);
  const c1 = applyFrame([rx + rw - 1, 0, rz + rd - 1], frame);
  return {
    from: [Math.min(c0[0], c1[0]), floorY, Math.min(c0[2], c1[2])],
    to: [Math.max(c0[0], c1[0]), floorY + floorH, Math.max(c0[2], c1[2])],
  };
};

const ROTATE_CORNER: Readonly<Record<'nw' | 'ne' | 'se' | 'sw', readonly [number, number]>> = {
  nw: [-1, -1],
  ne: [1, -1],
  se: [1, 1],
  sw: [-1, 1],
};

export const transformXZ = ([x, z]: IntVec2, frame: FrameTransform): IntVec2 => {
  const [dx, , dz] = applyLinear([x, 0, z], frame);
  return [dx + 0, dz + 0];
};

export const transformAnchor = (
  anchor: CardinalFacing | 'nw' | 'ne' | 'sw' | 'se' | 'center',
  frame: FrameTransform,
): CardinalFacing | 'nw' | 'ne' | 'sw' | 'se' | 'center' => {
  if (anchor === 'center') return 'center';
  if (isCardinal(anchor)) return transformFacing(anchor, frame);
  const [fx, fz] = transformXZ(ROTATE_CORNER[anchor], frame);
  return fx < 0 ? (fz < 0 ? 'nw' : 'sw') : fz < 0 ? 'ne' : 'se';
};

// --- Room spatial index ---

interface SpatialBounds {
  readonly from: IntVec3;
  readonly to: IntVec3;
}

export interface RoomIndex {
  readonly isRoomInterior: (x: number, y: number, z: number) => boolean;
  readonly rooms: ReadonlyMap<string, StructureRoomMeta>;
  readonly overlappingRoom: (bounds: SpatialBounds) => StructureRoomMeta | undefined;
  readonly registerRoom: (room: StructureRoomMeta) => void;
  readonly roofBounds: (on: string) => SpatialBounds | undefined;
}

const bucket = (value: number) => Math.floor(value / 4);
function* roomBuckets({ from, to }: SpatialBounds) {
  for (let x = bucket(from[0] + 1); x <= bucket(to[0] - 1); x++)
    for (let y = bucket(from[1]); y <= bucket(to[1] - 1); y++)
      for (let z = bucket(from[2] + 1); z <= bucket(to[2] - 1); z++) yield packVoxelKey(x, y, z);
}

const roomsIntersect = ({ from, to }: SpatialBounds, prev: SpatialBounds) =>
  from[1] < prev.to[1] &&
  to[1] > prev.from[1] &&
  from[0] + 1 <= prev.to[0] - 1 &&
  to[0] - 1 >= prev.from[0] + 1 &&
  from[2] + 1 <= prev.to[2] - 1 &&
  to[2] - 1 >= prev.from[2] + 1;

interface RoomEntry {
  readonly room: StructureRoomMeta;
  readonly order: number;
}

const findOverlap = (buckets: ReadonlyMap<number, RoomEntry[]>, bounds: SpatialBounds) => {
  let first: RoomEntry | undefined;
  for (const key of roomBuckets(bounds)) {
    const list = buckets.get(key);
    if (!list) continue;
    for (const entry of list) {
      if (first && first.order <= entry.order) break;
      if (roomsIntersect(bounds, entry.room)) first = entry;
    }
  }
  return first?.room;
};

const markRoomInteriorBox = (
  interiors: Uint8Array,
  w: number,
  d: number,
  [x0, y0, z0]: IntVec3,
  [x1, y1, z1]: IntVec3,
): void => {
  for (let y = y0; y <= y1; y++)
    for (let z = z0; z <= z1; z++)
      interiors.fill(1, (y * d + z) * w + x0, (y * d + z) * w + x1 + 1);
};

const mergeRoomRoofBounds = (
  { from, to }: StructureRoomMeta,
  top: number,
  prev?: SpatialBounds,
): SpatialBounds =>
  prev
    ? {
        from: [
          Math.min(prev.from[0], from[0]),
          Math.max(prev.from[1], to[1]),
          Math.min(prev.from[2], from[2]),
        ],
        to: [Math.max(prev.to[0], to[0]), top, Math.max(prev.to[2], to[2])],
      }
    : { from: [from[0], to[1], from[2]], to: [to[0], top, to[2]] };

const createRoomIndex = (size: IntVec3): RoomIndex => {
  const buckets = new Map<number, RoomEntry[]>();
  const rooms = new Map<string, StructureRoomMeta>();
  const [w, h, d] = size;
  let interiors: Uint8Array | undefined;
  let all: SpatialBounds | undefined;
  return {
    rooms,
    overlappingRoom: (bounds) => findOverlap(buckets, bounds),
    isRoomInterior: (x, y, z) =>
      x >= 0 &&
      x < w &&
      y >= 0 &&
      y < h &&
      z >= 0 &&
      z < d &&
      interiors?.[(y * d + z) * w + x] === 1,
    registerRoom(room) {
      const entry = { room, order: rooms.size };
      for (const key of roomBuckets(room)) {
        const list = buckets.get(key);
        if (list) list.push(entry);
        else buckets.set(key, [entry]);
      }
      rooms.set(room.name, room);
      interiors ??= new Uint8Array(w * h * d);
      visitRoomInteriorBoxes(room, [0, d - 1], (a, b) =>
        markRoomInteriorBox(interiors!, w, d, a, b),
      );
      all = mergeRoomRoofBounds(room, h - 1, all);
    },
    roofBounds: (on) =>
      on === 'all' ? all : rooms.get(on) ? mergeRoomRoofBounds(rooms.get(on)!, h - 1) : undefined,
  };
};

// --- Opening plan ---

type OpeningCells = Map<number, StructureOpeningMeta | PaletteResolution>;
type FailFn = (code: string, message: string) => never;

const failCoreConflict = (
  prev: StructureOpeningMeta | PaletteResolution,
  meta: StructureOpeningMeta,
  pos: IntVec3,
  fail: FailFn,
): never => {
  const prior = 'kind' in prev ? ` with ${prev.room}.${prev.wall} ${prev.kind}` : '';
  return fail(
    'structure.opening-overlap',
    `Opening conflict on ${meta.room}.${meta.wall} at ${pos}${prior}`,
  );
};

const reserveOpeningCore = (
  cells: OpeningCells,
  existing: ReadonlyMap<number, StructureOpeningMeta | PaletteResolution>,
  meta: StructureOpeningMeta,
  fail: FailFn,
): void => {
  const { from, to } = meta;
  for (let x = from[0]; x <= to[0]; x++)
    for (let y = from[1]; y <= to[1]; y++)
      for (let z = from[2]; z <= to[2]; z++) {
        const key = packVoxelKey(x, y, z);
        const prev = cells.get(key) ?? existing.get(key);
        if (prev) failCoreConflict(prev, meta, [x, y, z], fail);
        cells.set(key, meta);
      }
};

interface TrimWrite {
  readonly pos: IntVec3;
  readonly block: PaletteResolution;
}

const mergeOpeningTrim = (
  existing: OpeningCells,
  fail: FailFn,
  cells: OpeningCells,
  meta: StructureOpeningMeta,
  trim: ReadonlyMap<number, TrimWrite>,
  writes: { pos: IntVec3; block: PaletteResolution | null }[],
) => {
  for (const [key, write] of trim) {
    const prev = cells.get(key) ?? existing.get(key);
    if (!prev) {
      cells.set(key, write.block);
      writes.push(write);
    } else if (
      'kind' in prev ||
      stateKey(prev.state) !== stateKey(write.block.state) ||
      prev.assetAlias !== write.block.assetAlias
    ) {
      fail(
        'structure.opening-overlap',
        `Trim conflict on ${meta.room}.${meta.wall} at ${write.pos}`,
      );
    }
  }
};

const stageOpeningWrites = (existing: OpeningCells, fail: FailFn) => {
  const added: StructureOpeningMeta[] = [];
  const cells: OpeningCells = new Map();
  const writes: { pos: IntVec3; block: PaletteResolution | null }[] = [];
  const stage = (meta: StructureOpeningMeta) => {
    const trim = new Map<number, TrimWrite>();
    return {
      carve: (x: number, y: number, z: number) => {
        writes.push({ pos: [x, y, z], block: null });
      },
      put: (x: number, y: number, z: number, state: BlockState, assetAlias: string | null) => {
        const key = packVoxelKey(x, y, z);
        const write: TrimWrite = { pos: [x, y, z], block: { state, assetAlias } };
        if (cells.get(key) === meta) writes.push(write);
        else trim.set(key, write);
      },
      finish: (bayGlazingFootprint: readonly BayGlazingFootprint[]) => {
        mergeOpeningTrim(existing, fail, cells, meta, trim, writes);
        added.push(bayGlazingFootprint.length ? { ...meta, bayGlazingFootprint } : meta);
      },
    };
  };
  return {
    cells,
    writes,
    added,
    delta: {
      reserve: (meta: StructureOpeningMeta) => reserveOpeningCore(cells, existing, meta, fail),
      stage,
    },
  };
};

export type OpeningDelta = ReturnType<typeof stageOpeningWrites>['delta'];

const createOpeningPlan = (size: IntVec3) => {
  const occupied: OpeningCells = new Map();
  const committed: StructureOpeningMeta[] = [];
  return {
    get committed(): readonly StructureOpeningMeta[] {
      return committed;
    },
    apply: (
      ctx: {
        readonly fail: FailFn;
        readonly putVoxel: (pos: IntVec3, state: BlockState, alias: string | null) => void;
      },
      prepare: (delta: OpeningDelta) => void,
    ) => {
      const { cells, writes, added, delta } = stageOpeningWrites(occupied, ctx.fail);
      prepare(delta);
      for (const { pos } of writes) {
        const error = voxelBoundsError(size, pos);
        if (error) ctx.fail('structure.out-of-bounds', error);
      }
      for (const { pos, block } of writes)
        ctx.putVoxel(pos, block?.state ?? AIR_STATE, block?.assetAlias ?? null);
      for (const [key, value] of cells) occupied.set(key, value);
      for (const meta of added) committed.push(meta);
    },
  };
};

// --- EvalState, palette preparation, voxel writes & grid finalization ---

export interface PaletteResolution {
  readonly state: BlockState;
  readonly assetAlias: string | null;
}
export type PreparedPalette = PaletteResolution | ((pos: IntVec3) => PaletteResolution);
const CARVED_AIR = Symbol('carved air');
export type VoxelWrite = BlockState | typeof CARVED_AIR;

export interface EvalState extends RoomIndex {
  readonly rootPath: string;
  readonly units: ReadonlyMap<string, ResolvedStructureUnit>;
  readonly relative: (owner: string, specifier: string) => string;
  readonly evaluatedGridCache?: Map<string, EvaluatedStructureResult>;
  readonly groundY: number;
  readonly seed: number;
  readonly size: IntVec3;
  readonly voxels: Int32Array;
  readonly customTags: (string | null)[];
  readonly carvedAir: Uint8Array;
  readonly nbtSuspensions: NbtSuspension[];
  readonly protectedAir: Uint8Array;
  readonly stateToIdx: Map<string, number>;
  readonly states: GridState[];
  catalog: StructureCatalog;
  readonly usedImports: Map<string, Set<string>>;
  readonly palettes: Map<string, Map<string, PreparedPalette>>;
  readonly usedPaletteKeys: Map<string, Set<string>>;
  readonly usedPrefabs: Map<string, Set<string>>;
  readonly floors: StructureFloorMeta[];
  readonly floorNames: Set<string>;
  readonly openingPlan: ReturnType<typeof createOpeningPlan>;
  readonly sockets: StructureSocketMeta[];
  readonly socketIds: Set<string>;
  readonly chimneyTops: IntVec3[];
  readonly intentionalBreaches: IntVec3[];
  readonly crownLobes: AuthoredCanopyLobe[];
  readonly treeLimbs: AuthoredLimbSegment[];
  readonly interiorSpecs: {
    readonly ownerPath: string;
    readonly op: InteriorRoomOp;
    readonly frame?: FrameTransform;
  }[];
  currentFloor: StructureFloorMeta | null;
  hasRoofTrim: boolean;
  roofCount: number;
  dormerCount: number;
  chimneyCount: number;
  opCount: number;
  prefabUses: number;
  readonly stats: {
    roomCount: number;
    facadeCount: number;
    stairCount: number;
    weatheringCount: number;
    rawSetCount: number;
  };
}

import { failEval } from './spatial';
export { failEval } from './spatial';

export const createEvalState = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, ResolvedStructureUnit>,
  relative: (owner: string, specifier: string) => string,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  originY = 0,
): EvalState => {
  const root = units.get(rootPath)!;
  const rawSize = root.size!;
  if (!Number.isSafeInteger(originY) || originY > 0)
    throw new StructureInputError({
      code: 'structure.size',
      file: rootPath,
      pointer: 'build',
      expected: STRUCTURE_BOUNDS_EXPECTED,
      actual: `invalid subterranean originY ${originY}`,
    });
  const size: IntVec3 = originY < 0 ? [rawSize[0], rawSize[1] - originY, rawSize[2]] : rawSize;
  const volume = computeValidatedStructureVolume(size);
  if (volume === null)
    throw new StructureInputError({
      code: 'structure.size',
      file: rootPath,
      pointer: 'build',
      expected: STRUCTURE_BOUNDS_EXPECTED,
      actual: `(${size[0]}, ${size[1]}, ${size[2]}) with originY ${originY}`,
    });
  return {
    rootPath,
    units,
    relative,
    evaluatedGridCache,
    seed: root.seed,
    groundY: -originY,
    size,
    voxels: new Int32Array(volume).fill(-1),
    customTags: new Array<string | null>(volume).fill(null),
    carvedAir: new Uint8Array(volume),
    nbtSuspensions: [],
    protectedAir: new Uint8Array(volume),
    catalog,
    stateToIdx: new Map([['air', 0]]),
    states: [emptyCell],
    usedImports: new Map([...units.keys()].map((k) => [k, new Set<string>()])),
    palettes: new Map(),
    usedPaletteKeys: new Map([...units.keys()].map((k) => [k, new Set<string>()])),
    usedPrefabs: new Map([...units.keys()].map((k) => [k, new Set<string>()])),
    floors: [],
    floorNames: new Set(),
    ...createRoomIndex(size),
    openingPlan: createOpeningPlan(size),
    sockets: [],
    socketIds: new Set(),
    chimneyTops: [],
    intentionalBreaches: [],
    crownLobes: [],
    treeLimbs: [],
    interiorSpecs: [],
    currentFloor: null,
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    opCount: 0,
    prefabUses: 0,
    stats: { roomCount: 0, facadeCount: 0, stairCount: 0, weatheringCount: 0, rawSetCount: 0 },
  };
};

const isEmptyWrite = (
  blockState: VoxelWrite,
): blockState is typeof CARVED_AIR | (BlockState & { block: 'air' }) =>
  blockState === CARVED_AIR || blockState.block === 'air';

export const putVoxel = (
  state: EvalState,
  ownerPath: string,
  pos: IntVec3,
  blockState: VoxelWrite,
  assetAlias: string | null,
  protectAir = false,
): void => {
  const [w, , d] = state.size;
  const [x, y, z] = pos;
  const error = voxelBoundsError(state.size, pos);
  if (error) failEval(ownerPath, 'structure.out-of-bounds', error);
  const index = (y * d + z) * w + x;
  state.carvedAir[index] = blockState === CARVED_AIR ? 1 : 0;
  if (isEmptyWrite(blockState)) {
    state.voxels[index] = 0;
    state.customTags[index] = null;
    if (protectAir) state.protectedAir[index] = 1;
    return;
  }
  state.voxels[index] = internGridState(
    state.catalog.blocks,
    state.states,
    state.stateToIdx,
    blockState,
  );
  state.customTags[index] = assetAlias;
};

const putUnprotected = (
  state: EvalState,
  ownerPath: string,
  pos: IntVec3,
  blockState: BlockState,
  assetAlias: string | null,
): void => {
  const [w, , d] = state.size;
  if (!state.protectedAir[(pos[1] * d + pos[2]) * w + pos[0]])
    putVoxel(state, ownerPath, pos, blockState, assetAlias);
};

const prepareWeightedPalette = (
  entries: readonly { readonly state: BlockState; readonly weight: number }[],
  seed: number,
  validate: (state: BlockState) => void,
): ((pos: IntVec3) => PaletteResolution) => {
  let total = 0;
  const options = entries.map(({ state, weight }) => {
    validate(state);
    total += weight;
    return { limit: total, weight, material: { state, assetAlias: null } };
  });
  const tolerance = Number.EPSILON * options.length * total * 2;
  const resolveBoundary = (remaining: number): PaletteResolution => {
    for (const option of options) {
      remaining -= option.weight;
      if (remaining <= 0) return option.material;
    }
    return options[options.length - 1]!.material;
  };
  return ([x, y, z]) => {
    const target = hash3d(x, y, z, seed) * total;
    let [low, high] = [0, options.length - 1];
    while (low < high) {
      const mid = (low + high) >>> 1;
      const limit = options[mid]!.limit;
      if (Math.abs(target - limit) <= tolerance || !Number.isFinite(target))
        return resolveBoundary(target);
      if (target <= limit) high = mid;
      else low = mid + 1;
    }
    return options[low]!.material;
  };
};

const markPaletteReference = (state: EvalState, ownerPath: string, key: string) => {
  const owner = key in state.units.get(ownerPath)!.palette ? ownerPath : state.rootPath;
  const entry = state.units.get(owner)!.palette[key];
  if (entry) state.usedPaletteKeys.get(owner)?.add(key);
  if (entry?.kind === 'asset') state.usedImports.get(owner)?.add(entry.alias);
  return owner;
};

const prepareNamedEntry = (
  state: EvalState,
  targetOwner: string,
  entry: StructurePaletteEntry,
): PreparedPalette => {
  if (entry.kind === 'block') {
    assertCatalogBlock(state.catalog.blocks, targetOwner, entry.state);
    return { state: entry.state, assetAlias: null };
  }
  if (entry.kind === 'mix') {
    return prepareWeightedPalette(entry.entries, state.seed, (block) =>
      assertCatalogBlock(state.catalog.blocks, targetOwner, block),
    );
  }
  assertCatalogBlock(state.catalog.blocks, targetOwner, entry.fallback);
  return { state: entry.fallback, assetAlias: `${targetOwner}#${entry.alias}` };
};

const preparePaletteEntry = (
  state: EvalState,
  keyOrState: string,
  ownerPath: string,
): PreparedPalette => {
  const targetOwner = markPaletteReference(state, ownerPath, keyOrState);
  const entry = state.units.get(targetOwner)!.palette[keyOrState];
  if (!entry && (keyOrState === 'air' || state.catalog.blocks.has(keyOrState)))
    return { state: { block: keyOrState }, assetAlias: null };
  if (!entry)
    return failEval(ownerPath, 'structure.unknown-block', `Unknown palette key "${keyOrState}"`);
  let palette = state.palettes.get(targetOwner);
  if (!palette) {
    palette = new Map();
    state.palettes.set(targetOwner, palette);
  }
  const cached = palette.get(keyOrState);
  if (cached) return cached;
  const prepared = prepareNamedEntry(state, targetOwner, entry);
  palette.set(keyOrState, prepared);
  return prepared;
};

export const resolvePaletteEntry = (
  state: EvalState,
  keyOrState: string,
  ownerPath: string,
  pos: IntVec3 = [0, 0, 0],
): PaletteResolution => {
  const material = preparePaletteEntry(state, keyOrState, ownerPath);
  return typeof material === 'function' ? material(pos) : material;
};

const buildCustomPlacementsFromTags = (
  size: IntVec3,
  voxels: Int32Array,
  states: readonly GridState[],
  customTags: readonly (string | null)[],
): readonly StructureCustomPlacement[] => {
  const [w, , d] = size;
  const placements: StructureCustomPlacement[] = [];
  for (let idx = 0; idx < customTags.length; idx += 1) {
    const alias = customTags[idx];
    if (!alias) continue;
    const state = states[voxels[idx]!]!;
    placements.push({
      x: idx % w,
      y: Math.floor(idx / (w * d)),
      z: Math.floor(idx / w) % d,
      assetAlias: alias,
      fallbackState: stateLiteral(state),
      facing: state.facing ?? 'north',
    });
  }
  return placements;
};

export const finalizeEvaluatedGrid = (
  root: ResolvedStructureUnit,
  state: EvalState,
  rooms: readonly StructureRoomMeta[],
  openings: readonly StructureOpeningMeta[],
  interiors?: StructureGrid['interiors'],
): StructureGrid => ({
  id: root.id,
  dataVersion: root.dataVersion,
  density: root.density,
  seed: root.seed,
  size: state.size,
  states: state.states,
  voxels: publishReadonly(state.voxels),
  customTags: state.customTags,
  customPlacements: buildCustomPlacementsFromTags(
    state.size,
    state.voxels,
    state.states,
    state.customTags,
  ),
  floors: state.floors,
  rooms,
  openings,
  sockets: state.sockets,
  trim: state.catalog.trim,
  hasRoofTrim: state.hasRoofTrim,
  roofCount: state.roofCount,
  dormerCount: state.dormerCount,
  chimneyCount: state.chimneyCount,
  semanticStats: Object.freeze({ ...state.stats }),
  ...(interiors && interiors.length > 0 ? { interiors } : {}),
});

// --- Static hygiene & prefab resolution ---

const addDefined = (keys: Set<string>, items: readonly (string | undefined)[]): void => {
  for (const item of items) if (item) keys.add(item);
};

const collectFacadeRefs = (op: Extract<StructureOp, { op: 'facade' }>, keys: Set<string>): void => {
  for (const o of op.openings)
    addDefined(keys, [
      o.block,
      o.glass,
      o.frame,
      o.sill,
      o.shutter,
      o.lintel,
      o.porch?.floor,
      o.porch?.pillars,
      o.porch?.lamps,
      o.porch?.steps,
    ]);
};

const collectWeatherRefs = (
  op: Extract<StructureOp, { op: 'weathering' }>,
  keys: Set<string>,
): void => {
  for (const r of op.rules) {
    if ('target' in r && r.target) keys.add(r.target);
    if ('into' in r && r.into) keys.add(r.into);
    if ('corners' in r) keys.add(r.corners);
    if ('rubble' in r && r.rubble) keys.add(r.rubble);
    if ('shard' in r && r.shard) keys.add(r.shard);
  }
};

const collectRoofRefs = (op: Extract<StructureOp, { op: 'roof' }>, keys: Set<string>): void => {
  addDefined(keys, [op.stair, op.ridge, op.trim, op.gable]);
  for (const c of op.chimneys ?? []) keys.add(c.block);
  for (const d of op.dormers ?? []) if (d.windowBlock) keys.add(d.windowBlock);
};

const collectSimpleOpRefs = (
  op: StructureOp,
  keys: Set<string>,
  imports: Set<string>,
  prefabs: Set<string>,
): void => {
  if (op.op === 'place') {
    const [head, tail] = op.prefab.split('.');
    if (tail) imports.add(head!);
    else prefabs.add(head!);
  } else if (op.op === 'roof') {
    collectRoofRefs(op, keys);
  } else if (op.op === 'room') {
    if (op.program) imports.add(op.program.split('.')[0]!);
    addDefined(keys, [op.plinth, op.floor, op.wall, op.frame, op.ceiling]);
  } else if (op.op === 'staircase') addDefined(keys, [op.stair, op.landing, op.rail]);
  else if ('block' in op && typeof op.block === 'string') keys.add(op.block);
};

const collectOpStaticRefs = (
  op: StructureOp,
  keys: Set<string>,
  imports: Set<string>,
  prefabs: Set<string>,
): void => {
  if (op.op === 'repeat' || op.op === 'mirror' || op.op === 'floor') {
    for (const child of op.ops) collectOpStaticRefs(child, keys, imports, prefabs);
  } else if (op.op === 'facade') collectFacadeRefs(op, keys);
  else if (op.op === 'weathering') collectWeatherRefs(op, keys);
  else collectSimpleOpRefs(op, keys, imports, prefabs);
};

const markStaticRefs = (
  state: EvalState,
  ownerPath: string,
  ops: readonly StructureOp[],
  prefabIds = new Set<string>(),
): void => {
  const keys = new Set<string>();
  const imports = new Set<string>();
  for (const op of ops) collectOpStaticRefs(op, keys, imports, prefabIds);
  const unit = state.units.get(ownerPath)!;
  const localPrefabs = prefabIds.size ? new Map(unit.prefabs.map((p) => [p.id, p])) : undefined;
  for (const id of prefabIds) {
    const prefab = localPrefabs?.get(id);
    if (!prefab) continue;
    state.usedPrefabs.get(ownerPath)?.add(id);
    for (const op of prefab.ops) collectOpStaticRefs(op, keys, imports, prefabIds);
  }
  for (const key of keys) markPaletteReference(state, ownerPath, key);
  for (const alias of imports) state.usedImports.get(ownerPath)?.add(alias);
};

const checkUnitHygiene = (
  state: EvalState,
  filePath: string,
  unit: ResolvedStructureUnit,
): void => {
  const imports = new Set([
    ...state.usedImports.get(filePath)!,
    ...previewCameraAliases(unit.previews),
    ...(unit.hookAliases ?? []),
  ]);
  for (const record of Object.values(unit.records ?? {})) {
    if (record.schema === 'asset_ref') imports.add(record.value.source);
    if (record.schema === 'surface' && record.value.texture.includes('.'))
      imports.add(record.value.texture.split('.')[0]!);
  }
  if (unit.look?.preset.kind === 'design') imports.add(unit.look.preset.alias);
  const badImport = unit.imports.find((imp) => !imports.has(imp.alias));
  if (badImport)
    failEval(filePath, 'structure.unused-import', `Unused import "${badImport.alias}"`);
  const paletteKeys = state.usedPaletteKeys.get(filePath)!;
  const badKey = Object.keys(unit.palette).find((key) => !paletteKeys.has(key));
  if (badKey) failEval(filePath, 'structure.unused-palette', `Unused palette key "${badKey}"`);
  const prefabs = state.usedPrefabs.get(filePath)!;
  const badPrefab = unit.prefabs.find(
    (p) => !prefabs.has(p.id) && (filePath === state.rootPath || !p.exported),
  );
  if (badPrefab) failEval(filePath, 'structure.unused-prefab', `Unused prefab "${badPrefab.id}"`);
};

const collectReachableUnits = (state: EvalState): ReadonlySet<string> => {
  const reachable = new Set<string>();
  const stack = [state.rootPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (reachable.has(cur)) continue;
    reachable.add(cur);
    for (const imp of state.units.get(cur)?.imports ?? []) {
      const target = state.relative(cur, imp.path);
      if (state.units.get(target)?.kind === 'module' && !reachable.has(target)) stack.push(target);
    }
  }
  return reachable;
};

export const verifyReachableHygiene = (state: EvalState): void => {
  const reachable = collectReachableUnits(state);
  for (const path of reachable) {
    if (path === state.rootPath) continue;
    const exports = new Set<string>();
    for (const prefab of state.units.get(path)!.prefabs)
      if (prefab.exported) exports.add(prefab.id);
    markStaticRefs(state, path, [], exports);
  }
  for (const [filePath, unit] of state.units)
    if (reachable.has(filePath)) checkUnitHygiene(state, filePath, unit);
};

// --- Op context & core handlers (voxel, transform, anchor/weather, tree) ---

export interface StructureOpContext {
  readonly state: EvalState;
  readonly ownerPath: string;
  readonly frame: FrameTransform;
  readonly evalScalar: (expr: StructureScalarExpr, targetOwner?: string) => number;
  readonly evalFloat: (expr: StructureScalarExpr, targetOwner?: string) => number;
  readonly evalVec2: (vec: ExprVec2, targetOwner?: string) => IntVec2;
  readonly evalVec3: (vec: ExprVec3, targetOwner?: string) => IntVec3;
  readonly evalVec3Float: (
    vec: ExprVec3,
    targetOwner?: string,
  ) => readonly [number, number, number];
  readonly resolvePalette: (
    keyOrState: string,
    pos?: IntVec3,
    targetOwner?: string,
  ) => PaletteResolution;
  readonly putVoxel: (
    pos: IntVec3,
    blockState: VoxelWrite,
    assetAlias: string | null,
    protectAir?: boolean,
  ) => void;
  readonly putUnprotected: (
    pos: IntVec3,
    blockState: BlockState,
    assetAlias: string | null,
  ) => void;
  readonly fail: (code: string, message: string, targetOwner?: string) => never;
  readonly evalOp: (op: StructureOp) => void;
  readonly visitChildren: (ops: readonly StructureOp[], visit: StructureOpVisitor) => void;
  readonly evalChild: (op: StructureOp, frame?: FrameTransform, targetOwner?: string) => void;
}

export type StructureOpHandler = (ctx: StructureOpContext, op: StructureOp) => void;
type StructureOpVisitor = (ctx: StructureOpContext, op: StructureOp, execute: () => void) => void;

export const defineOpHandler = <K extends StructureOp['op']>(
  fn: (ctx: StructureOpContext, op: Extract<StructureOp, { op: K }>) => void,
): StructureOpHandler => fn as StructureOpHandler;

const paramsOf = (state: EvalState, ownerPath: string) => state.units.get(ownerPath)?.params ?? {};

export const createOpContext = (
  state: EvalState,
  ownerPath: string,
  frame: FrameTransform,
  depth: number,
  dispatchOp: StructureOpHandler,
  visit?: StructureOpVisitor,
): StructureOpContext => {
  const ctx: StructureOpContext = {
    state,
    ownerPath,
    frame,
    evalScalar: (expr, o = ownerPath) => evaluateScalarInt(expr, paramsOf(state, o), o),
    evalFloat: (expr, o = ownerPath) => evaluateScalarExpr(expr, paramsOf(state, o), o),
    evalVec2: (vec, o = ownerPath) => evaluateExprVec2(vec, paramsOf(state, o), o),
    evalVec3: (vec, o = ownerPath) => evaluateExprVec3(vec, paramsOf(state, o), o),
    evalVec3Float: (vec, o = ownerPath) => [
      evaluateScalarExpr(vec[0], paramsOf(state, o), o, 'vec3'),
      evaluateScalarExpr(vec[1], paramsOf(state, o), o, 'vec3'),
      evaluateScalarExpr(vec[2], paramsOf(state, o), o, 'vec3'),
    ],
    resolvePalette: (keyOrState, pos = [0, 0, 0], o = ownerPath) =>
      resolvePaletteEntry(state, keyOrState, o, pos),
    putVoxel: (pos, blockState, assetAlias, protectAir = false) =>
      putVoxel(state, ownerPath, pos, blockState, assetAlias, protectAir),
    putUnprotected: (pos, blockState, assetAlias) =>
      putUnprotected(state, ownerPath, pos, blockState, assetAlias),
    fail: (code, message, o = ownerPath) => failEval(o, code, message),
    evalOp: (op) => {
      if (++state.opCount > MAX_STRUCTURE_OPS || depth > 24)
        ctx.fail('structure.budget', 'Structure evaluation exceeded budget');
      if (!visit) return dispatchOp(ctx, op);
      visit(ctx, op, () =>
        dispatchOp(createOpContext(state, ownerPath, frame, depth, dispatchOp), op),
      );
    },
    visitChildren: (ops, visitor) => {
      const childCtx = createOpContext(state, ownerPath, frame, depth + 1, dispatchOp, visitor);
      for (const op of ops) childCtx.evalOp(op);
    },
    evalChild: (childOp, nextFrame = frame, nextOwner = ownerPath) => {
      createOpContext(state, nextOwner, nextFrame, depth + 1, dispatchOp, visit).evalOp(childOp);
    },
  };
  return Object.freeze(ctx);
};

// Region & voxel op handlers
type RegionOp = Extract<StructureOp, { op: 'box' | 'hollow' | 'walls' | 'frame' | 'carve' }>;
const regionLayer = (kind: RegionOp['op'], end: boolean): 'solid' | 'perimeter' | 'corners' =>
  kind === 'frame'
    ? end
      ? 'perimeter'
      : 'corners'
    : kind === 'walls' || (kind === 'hollow' && !end)
      ? 'perimeter'
      : 'solid';

const makeRegionWriter = (ctx: StructureOpContext, op: RegionOp): ((pos: IntVec3) => void) => {
  if (op.op === 'carve') return (pos) => ctx.putVoxel(pos, CARVED_AIR, null);
  const mat = preparePaletteEntry(ctx.state, op.block, ctx.ownerPath);
  if (typeof mat !== 'function') {
    const tx = transformBlockState(mat.state, ctx.frame);
    return (pos) => ctx.putVoxel(pos, tx, mat.assetAlias);
  }
  const cache = new Map<BlockState, BlockState>();
  return (pos) => {
    const res = mat(pos);
    let tx = cache.get(res.state);
    if (!tx) {
      tx = transformBlockState(res.state, ctx.frame);
      cache.set(res.state, tx);
    }
    ctx.putVoxel(pos, tx, res.assetAlias);
  };
};

const handleRegionOp = (ctx: StructureOpContext, op: RegionOp): void => {
  const [fMin, fMax] = [ctx.evalVec3(op.from), ctx.evalVec3(op.to)];
  const [x0, y0, z0] = [
    Math.min(fMin[0], fMax[0]),
    Math.min(fMin[1], fMax[1]),
    Math.min(fMin[2], fMax[2]),
  ];
  const [x1, y1, z1] = [
    Math.max(fMin[0], fMax[0]),
    Math.max(fMin[1], fMax[1]),
    Math.max(fMin[2], fMax[2]),
  ];
  const write = makeRegionWriter(ctx, op);
  const [xEnds, zEnds] = [Math.max(1, x1 - x0), Math.max(1, z1 - z0)];
  for (let y = y0; y <= y1; y++) {
    const layer = regionLayer(op.op, y === y0 || y === y1);
    const dz = layer === 'corners' ? zEnds : 1;
    for (let z = z0; z <= z1; z += dz) {
      const dx = layer === 'solid' || (layer === 'perimeter' && (z === z0 || z === z1)) ? 1 : xEnds;
      for (let x = x0; x <= x1; x += dx) write(applyFrameScalars(x, y, z, ctx.frame));
    }
  }
};

const handleSetOp = (ctx: StructureOpContext, op: Extract<StructureOp, { op: 'set' }>): void => {
  ctx.state.stats.rawSetCount += 1;
  const pos = applyFrame(ctx.evalVec3(op.at), ctx.frame);
  const res = ctx.resolvePalette(op.block, pos);
  const blockState = op.facing ? withBlockFacing(res.state, op.facing) : res.state;
  ctx.putVoxel(pos, transformBlockState(blockState, ctx.frame), res.assetAlias);
};

// Transform, anchor & weathering handlers
const resolveStructurePrefab = (state: EvalState, ownerPath: string, ref: string) => {
  const dot = ref.indexOf('.');
  if (dot === -1) {
    const found = state.units.get(ownerPath)?.prefabs.find((p) => p.id === ref);
    if (!found) return failEval(ownerPath, 'structure.unknown-prefab', `Unknown prefab "${ref}"`);
    state.usedPrefabs.get(ownerPath)?.add(found.id);
    return { targetPath: ownerPath, ops: found.ops };
  }
  const [alias, name] = [ref.slice(0, dot), ref.slice(dot + 1)];
  const imp = state.units.get(ownerPath)?.imports.find((i) => i.alias === alias);
  if (!imp)
    return failEval(ownerPath, 'structure.unknown-import', `Unknown import alias "${alias}"`);
  state.usedImports.get(ownerPath)?.add(alias);
  const targetPath = state.relative(ownerPath, imp.path);
  const found = state.units.get(targetPath)?.prefabs.find((p) => p.id === name && p.exported);
  if (!found)
    return failEval(ownerPath, 'structure.unknown-prefab', `Unknown exported prefab "${ref}"`);
  state.usedPrefabs.get(targetPath)?.add(found.id);
  return { targetPath, ops: found.ops };
};

const roomWallCenter = (room: StructureRoomMeta, wall: CardinalFacing): IntVec3 => {
  const [cx, cz, y] = [
    Math.floor((room.from[0] + room.to[0]) / 2),
    Math.floor((room.from[2] + room.to[2]) / 2),
    room.from[1] + 1,
  ];
  if (wall === 'north') return [cx, y, room.from[2]];
  if (wall === 'south') return [cx, y, room.to[2]];
  return wall === 'west' ? [room.from[0], y, cz] : [room.to[0], y, cz];
};

const resolveSocketPosition = (
  op: Extract<StructureOp, { op: 'anchor' }>,
  at: IntVec3 | null,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  frame: FrameTransform,
  direction: CardinalFacing | undefined,
  ownerPath: string,
): IntVec3 => {
  const room = op.room === undefined ? undefined : rooms.get(op.room);
  if (room && at) {
    const [sx, , sz] = applyLinear([1, 0, 1], frame);
    const [dx, dy, dz] = applyLinear(at, frame);
    return [
      (sx < 0 ? room.to[0] : room.from[0]) + dx,
      room.from[1] + dy,
      (sz < 0 ? room.to[2] : room.from[2]) + dz,
    ];
  }
  if (room && direction) return roomWallCenter(room, direction);
  if (op.room === undefined && at) return applyFrame(at, frame);
  return failEval(ownerPath, 'structure.unknown-room', `Unknown room in anchor "${op.name}"`);
};

const buildSocketMeta = (
  op: Extract<StructureOp, { op: 'anchor' }>,
  at: IntVec3 | null,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  frame: FrameTransform,
  direction: CardinalFacing | undefined,
  ownerPath: string,
): StructureSocketMeta => ({
  id: op.name,
  position: resolveSocketPosition(op, at, rooms, frame, direction, ownerPath),
  normal: direction ?? 'south',
  schema: op.schema,
  ...(op.pool ? { pool: op.pool } : {}),
  ...(op.target ? { target: op.target } : {}),
});

export const handleWeatherOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'weathering' }>,
): void => {
  const { state, ownerPath } = ctx;
  state.stats.weatheringCount += 1;
  applyWeatheringRules(
    {
      seed: state.seed,
      groundY: state.groundY,
      size: state.size,
      voxels: state.voxels,
      states: state.states,
      blocks: state.catalog.blocks,
      rooms: state.rooms,
      chimneyTops: state.chimneyTops,
      openings: state.openingPlan.committed,
      protectedAir: state.protectedAir,
      customTags: state.customTags,
      ownerPath,
      resolve: (k, o, p) => resolvePaletteEntry(state, k, o, p),
      isEmptyWrite,
      put: (x, y, z, s, a) => putVoxel(state, ownerPath, [x, y, z], s, a),
      recordBreach: (x, y, z) => state.intentionalBreaches.push([x, y, z]),
    },
    op.rules,
  );
};

const handleRepeatOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'repeat' }>,
): void => {
  const count = ctx.evalScalar(op.count);
  if (!Number.isInteger(count) || count < 0 || count > 64)
    ctx.fail(
      'structure.syntax',
      `repeat count = ${describeScalar(op.count)} must be an integer in 0..64, got ${count}`,
    );
  if (count === 0) return markStaticRefs(ctx.state, ctx.ownerPath, op.ops);
  for (let i = 0; i < count; i += 1) {
    const sub = composeFrames(ctx.frame, {
      offset: stepOffset(op.axis, i * op.step),
      rotate: 0,
      mirrorX: false,
    });
    for (const child of op.ops) ctx.evalChild(child, sub);
  }
};

const handleMirrorOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'mirror' }>,
): void => {
  for (const child of op.ops) ctx.evalChild(child);
  const mirrored = composeFrames(ctx.frame, mirrorFrame(op.axis, op.center));
  for (const child of op.ops) ctx.evalChild(child, mirrored);
};

const handlePlaceOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'place' }>,
): void => {
  ctx.state.prefabUses += 1;
  const target = resolveStructurePrefab(ctx.state, ctx.ownerPath, op.prefab);
  const sub = composeFrames(ctx.frame, {
    offset: ctx.evalVec3(op.at),
    rotate: op.rotate,
    mirrorX: false,
  });
  for (const child of target.ops) ctx.evalChild(child, sub, target.targetPath);
};

const handleAnchorOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'anchor' }>,
): void => {
  if (ctx.state.socketIds.has(op.name))
    ctx.fail('structure.duplicate-socket', `Duplicate anchor "${op.name}"`);
  ctx.state.socketIds.add(op.name);
  const direction = op.facing ?? op.wall;
  ctx.state.sockets.push(
    buildSocketMeta(
      op,
      op.at ? ctx.evalVec3(op.at) : null,
      ctx.state.rooms,
      ctx.frame,
      direction ? transformFacing(direction, ctx.frame) : undefined,
      ctx.ownerPath,
    ),
  );
};

// Tree ops (limb & canopy)
const readPositiveRadius = (
  ctx: StructureOpContext,
  value: number,
  name: string,
  max: number,
): number => {
  if (!Number.isFinite(value) || value <= 0 || value > max)
    ctx.fail('structure.syntax', `${name} must be a positive number in (0, ${max}], got ${value}`);
  return value;
};

const readBoundedFloat = (
  ctx: StructureOpContext,
  value: number,
  name: string,
  min: number,
  max: number,
): number => {
  if (!Number.isFinite(value) || value < min || value > max)
    ctx.fail('structure.syntax', `${name} must be in ${min}..${max}, got ${value}`);
  return value;
};

const gridToStructurePt = ([gx, gy, gz]: Vec3Tuple, size: IntVec3, groundY: number): Vec3Tuple => [
  gx - size[0] * 0.5 + 0.5,
  gy - groundY,
  gz - size[2] * 0.5 + 0.5,
];

const assertLimbPointsInBounds = (ctx: StructureOpContext, points: readonly Vec3Tuple[]): void => {
  const [w, h, d] = ctx.state.size;
  for (const local of points) {
    if (!local.every(Number.isFinite))
      ctx.fail('structure.out-of-bounds', `limb point (${local.join(', ')}) is not finite`);
    const [x, y, z] = applyFrameFloat(local, ctx.frame);
    if (x < -0.5 || x > w - 0.5 || y < -0.5 || y > h - 0.5 || z < -0.5 || z > d - 0.5)
      ctx.fail('structure.out-of-bounds', `limb point (${x}, ${y}, ${z}) outside grid`);
  }
};

const assertCanopyCoreInBounds = (
  ctx: StructureOpContext,
  center: Vec3Tuple,
  radii: Vec3Tuple,
): void => {
  const [w, h, d] = ctx.state.size;
  for (const sx of [-1, 1])
    for (const sy of [-1, 1])
      for (const sz of [-1, 1]) {
        const [x, y, z] = applyFrameFloat(
          [center[0] + sx * radii[0], center[1] + sy * radii[1], center[2] + sz * radii[2]],
          ctx.frame,
        );
        if (x < -1 || x > w || y < -1 || y > h || z < -1 || z > d)
          ctx.fail('structure.out-of-bounds', `canopy core (${x}, ${y}, ${z}) outside grid`);
      }
};

const handleLimbOp = (ctx: StructureOpContext, op: StructureLimbOp): void => {
  const [fromLocal, toLocal] = [ctx.evalVec3Float(op.from), ctx.evalVec3Float(op.to)];
  const midLocal = op.mid ? ctx.evalVec3Float(op.mid) : undefined;
  assertLimbPointsInBounds(ctx, midLocal ? [fromLocal, midLocal, toLocal] : [fromLocal, toLocal]);
  const startRadius = readPositiveRadius(ctx, ctx.evalFloat(op.radius), 'limb radius', 12);
  const endRadius =
    op.endRadius !== undefined
      ? readPositiveRadius(ctx, ctx.evalFloat(op.endRadius), 'limb end_radius', 12)
      : startRadius;
  const [fromGrid, toGrid] = [
    applyFrameFloat(fromLocal, ctx.frame),
    applyFrameFloat(toLocal, ctx.frame),
  ];
  const midGrid = midLocal ? applyFrameFloat(midLocal, ctx.frame) : undefined;
  const res = ctx.resolvePalette(op.block, [
    Math.round(fromGrid[0]),
    Math.round(fromGrid[1]),
    Math.round(fromGrid[2]),
  ]);
  const [dx, dy, dz] = [
    Math.abs(toGrid[0] - fromGrid[0]),
    Math.abs(toGrid[1] - fromGrid[1]),
    Math.abs(toGrid[2] - fromGrid[2]),
  ];
  const axis: 'x' | 'y' | 'z' = dy >= dx && dy >= dz ? 'y' : dx >= dz ? 'x' : 'z';
  const isBark = resolveGridState(ctx.state.catalog.blocks, res.state).descriptor.bark;
  const state = isBark && !res.state.axis ? { ...res.state, axis } : res.state;
  const gridState =
    ctx.state.states[
      internGridState(ctx.state.catalog.blocks, ctx.state.states, ctx.state.stateToIdx, state)
    ]!;
  ctx.state.treeLimbs.push({
    from: gridToStructurePt(fromGrid, ctx.state.size, ctx.state.groundY),
    to: gridToStructurePt(toGrid, ctx.state.size, ctx.state.groundY),
    ...(midGrid ? { mid: gridToStructurePt(midGrid, ctx.state.size, ctx.state.groundY) } : {}),
    startRadius,
    endRadius,
    block: gridState.block,
    barkSurface: gridState.descriptor.side,
  });
};

const handleCanopyOp = (ctx: StructureOpContext, op: StructureCanopyOp): void => {
  const [centerLocal, radii] = [ctx.evalVec3Float(op.center), ctx.evalVec3Float(op.radii)];
  for (const r of radii) readPositiveRadius(ctx, r, 'canopy radii', 24);
  const density =
    op.density !== undefined
      ? readBoundedFloat(ctx, ctx.evalFloat(op.density), 'canopy density', 1, 100)
      : 82;
  const hollow =
    op.hollow !== undefined
      ? readBoundedFloat(ctx, ctx.evalFloat(op.hollow), 'canopy hollow', 0, 95)
      : 0;
  const droop =
    op.droop !== undefined
      ? readBoundedFloat(ctx, ctx.evalFloat(op.droop), 'canopy droop', 0, 32)
      : 0;
  assertCanopyCoreInBounds(ctx, centerLocal, radii);
  const centerGrid = applyFrameFloat(centerLocal, ctx.frame);
  const res = ctx.resolvePalette(op.block, [
    Math.round(centerGrid[0]),
    Math.round(centerGrid[1]),
    Math.round(centerGrid[2]),
  ]);
  const gridState =
    ctx.state.states[
      internGridState(ctx.state.catalog.blocks, ctx.state.states, ctx.state.stateToIdx, res.state)
    ]!;
  const extent: Vec3Tuple =
    ctx.frame.rotate === 90 || ctx.frame.rotate === 270 ? [radii[2], radii[1], radii[0]] : radii;
  ctx.state.crownLobes.push({
    center: gridToStructurePt(centerGrid, ctx.state.size, ctx.state.groundY),
    extent,
    species: gridState.block,
    density: density / 100,
    ...(hollow > 0 ? { hollow: hollow / 100 } : {}),
    droopM: droop,
  });
};

const TRANSFORM_GROUP_HANDLERS: Readonly<
  Record<'repeat' | 'mirror' | 'place', StructureOpHandler>
> = {
  repeat: defineOpHandler<'repeat'>(handleRepeatOp),
  mirror: defineOpHandler<'mirror'>(handleMirrorOp),
  place: defineOpHandler<'place'>(handlePlaceOp),
};

export const getTransformGroupHandler = (op: StructureOp): StructureOpHandler | undefined =>
  op.op === 'repeat' || op.op === 'mirror' || op.op === 'place'
    ? TRANSFORM_GROUP_HANDLERS[op.op]
    : undefined;

export const CORE_OP_HANDLERS: Readonly<
  Record<
    | 'set'
    | 'box'
    | 'hollow'
    | 'walls'
    | 'frame'
    | 'carve'
    | 'repeat'
    | 'mirror'
    | 'place'
    | 'anchor'
    | 'hook_decl'
    | 'limb'
    | 'canopy',
    StructureOpHandler
  >
> = {
  set: defineOpHandler<'set'>(handleSetOp),
  box: defineOpHandler<'box'>(handleRegionOp),
  hollow: defineOpHandler<'hollow'>(handleRegionOp),
  walls: defineOpHandler<'walls'>(handleRegionOp),
  frame: defineOpHandler<'frame'>(handleRegionOp),
  carve: defineOpHandler<'carve'>(handleRegionOp),
  ...TRANSFORM_GROUP_HANDLERS,
  anchor: defineOpHandler<'anchor'>(handleAnchorOp),
  hook_decl: () => undefined,
  limb: defineOpHandler<'limb'>(handleLimbOp),
  canopy: defineOpHandler<'canopy'>(handleCanopyOp),
};
