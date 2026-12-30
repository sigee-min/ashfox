import type { ChimneyShaft } from '../roof/roofDeck';
import { type FrameTransform } from './transform';
import {
  StructureInputError,
  computeValidatedStructureVolume,
  STRUCTURE_BOUNDS_EXPECTED,
  type IntVec3,
  type ResolvedStructureUnit,
  type StructurePaletteEntry,
} from '../../../project/structure/contract';
import { hash3d } from '../../../math/noise';
import { AIR_STATE, stateKey, type BlockState } from '../../../project/structure/block';
import type { InteriorRoomOp } from '../../../project/structure/interiorDef';
import {
  brickField,
  fillBox,
  StructureBudget,
  writeCell,
  readCell,
  type BrickField,
} from '../bricks';
import type {
  NbtSuspension,
  StructureCustomPlacement,
  StructureFloorMeta,
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
  StructureSocketMeta,
} from '../contract';
import { failEval, classifyRoomCell } from '../spatial';
import {
  assertCatalogBlock,
  emptyCell,
  internGridState,
  packVoxelKey,
  voxelBoundsError,
  type GridState,
  type StructureCatalog,
} from '../tiles';

// --- Room spatial index ---

interface SpatialBounds {
  readonly from: IntVec3;
  readonly to: IntVec3;
}

interface RoomIndex {
  readonly isRoomInterior: (x: number, y: number, z: number) => boolean;
  readonly rooms: ReadonlyMap<string, StructureRoomMeta>;
  readonly overlappingRoom: (bounds: SpatialBounds) => StructureRoomMeta | undefined;
  readonly registerRoom: (room: StructureRoomMeta) => void;
  readonly roofBounds: (on: string) => SpatialBounds | undefined;
}

const bucket = (value: number) => Math.floor(value / 16);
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
      (buckets
        .get(packVoxelKey(bucket(x), bucket(y), bucket(z)))
        ?.some(({ room }) => classifyRoomCell(room, x, y, z) === 'interior') ??
        false),
    registerRoom(room) {
      const entry = { room, order: rooms.size };
      for (const key of roomBuckets(room)) {
        const list = buckets.get(key);
        if (list) list.push(entry);
        else buckets.set(key, [entry]);
      }
      rooms.set(room.name, room);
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
      finish: (glazingFootprint: StructureOpeningMeta['glazingFootprint']) => {
        mergeOpeningTrim(existing, fail, cells, meta, trim, writes);
        added.push(glazingFootprint ? { ...meta, glazingFootprint } : meta);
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
type PreparedPalette = PaletteResolution | ((pos: IntVec3) => PaletteResolution);
export const CARVED_AIR = Symbol('carved air');
export type VoxelWrite = BlockState | typeof CARVED_AIR;

export interface EvalState extends RoomIndex {
  readonly rootPath: string;
  readonly units: ReadonlyMap<string, ResolvedStructureUnit>;
  readonly relative: (owner: string, specifier: string) => string;
  readonly groundY: number;
  readonly seed: number;
  readonly size: IntVec3;
  readonly budget: StructureBudget;
  readonly voxels: BrickField;
  readonly customTags: ReadonlyMap<number, string>;
  readonly writeTag: (index: number, alias: string | null) => void;
  readonly carvedAir: BrickField;
  readonly nbtSuspensions: NbtSuspension[];
  readonly protectedAir: BrickField;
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
  readonly placedAnchors: import('../../../hooks/contract').HookAnchorPlacement[];
  readonly placements: Map<string, number>;
  readonly shafts: ChimneyShaft[];
  readonly intentionalBreaches: IntVec3[];
  readonly interiorSpecs: {
    readonly ownerPath: string;
    readonly op: InteriorRoomOp;
    readonly frame?: FrameTransform;
  }[];
  currentFloor: StructureFloorMeta | null;
  hasRoofTrim: boolean;
  roofCount: number;
  dormerCount: number;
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

const TAG_BYTES = 48;

export const createEvalState = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, ResolvedStructureUnit>,
  relative: (owner: string, specifier: string) => string,
  originY = 0,
  signal?: AbortSignal,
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
  const budget = new StructureBudget(rootPath, signal);
  const customTags = new Map<number, string>();
  return {
    rootPath,
    units,
    relative,
    seed: root.seed,
    groundY: -originY,
    size,
    budget,
    voxels: brickField(size, -1),
    customTags,
    writeTag(index, alias) {
      if (alias === null) {
        if (customTags.delete(index)) budget.release(TAG_BYTES);
        return;
      }
      const previous = customTags.get(index);
      if (previous === alias) return;
      if (previous === undefined) budget.reserve(TAG_BYTES);
      customTags.set(index, alias);
    },
    carvedAir: brickField(size),
    nbtSuspensions: [],
    protectedAir: brickField(size),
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
    placedAnchors: [],
    placements: new Map(),
    shafts: [],
    intentionalBreaches: [],
    interiorSpecs: [],
    currentFloor: null,
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    opCount: 0,
    prefabUses: 0,
    stats: { roomCount: 0, facadeCount: 0, stairCount: 0, weatheringCount: 0, rawSetCount: 0 },
  };
};

export const isEmptyWrite = (
  blockState: VoxelWrite,
): blockState is typeof CARVED_AIR | (BlockState & { block: 'air' }) =>
  blockState === CARVED_AIR || blockState.block === 'air';

export function putBox(
  state: EvalState,
  owner: string,
  a: IntVec3,
  b: IntVec3,
  block: VoxelWrite,
  alias: string | null,
) {
  const error = voxelBoundsError(state.size, a) ?? voxelBoundsError(state.size, b);
  if (error) failEval(owner, 'structure.out-of-bounds', error);
  const lo: IntVec3 = [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])];
  const hi: IntVec3 = [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])];
  const count = (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
  state.budget.visit(count);
  const v = isEmptyWrite(block)
    ? 0
    : internGridState(state.catalog.blocks, state.states, state.stateToIdx, block);
  fillBox(state.carvedAir, lo, hi, Number(block === CARVED_AIR), state.budget);
  fillBox(state.voxels, lo, hi, v, state.budget);
  if (!alias && !state.customTags.size) return;
  const [w, , d] = state.size;
  for (let y = lo[1]; y <= hi[1]; y++)
    for (let z = lo[2]; z <= hi[2]; z++)
      for (let x = lo[0]; x <= hi[0]; x++) state.writeTag((y * d + z) * w + x, v ? alias : null);
}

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
  state.budget.visit(1);
  writeCell(state.carvedAir, index, blockState === CARVED_AIR ? 1 : 0, state.budget);
  if (isEmptyWrite(blockState)) {
    writeCell(state.voxels, index, 0, state.budget);
    state.writeTag(index, null);
    if (protectAir) writeCell(state.protectedAir, index, 1, state.budget);
    return;
  }
  writeCell(
    state.voxels,
    index,
    internGridState(state.catalog.blocks, state.states, state.stateToIdx, blockState),
    state.budget,
  );
  state.writeTag(index, assetAlias);
};

export const putUnprotected = (
  state: EvalState,
  ownerPath: string,
  pos: IntVec3,
  blockState: BlockState,
  assetAlias: string | null,
): void => {
  const [w, , d] = state.size;
  if (!readCell(state.protectedAir, (pos[1] * d + pos[2]) * w + pos[0]))
    putVoxel(state, ownerPath, pos, blockState, assetAlias);
};

const prepareWeightedPalette = (
  { entries, patch }: Extract<StructurePaletteEntry, { kind: 'mix' }>,
  { seed, groundY }: EvalState,
  validate: (state: BlockState) => void,
): ((pos: IntVec3) => PaletteResolution) => {
  // Unit sampling keeps its seeded grid address. Larger cubes align to authored Y = 0.
  const offset = patch === 1 ? 0 : groundY;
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
    const target =
      hash3d(Math.floor(x / patch), Math.floor((y - offset) / patch), Math.floor(z / patch), seed) *
      total;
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

export const markPaletteReference = (state: EvalState, ownerPath: string, key: string) => {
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
    return prepareWeightedPalette(entry, state, (block) =>
      assertCatalogBlock(state.catalog.blocks, targetOwner, block),
    );
  }
  assertCatalogBlock(state.catalog.blocks, targetOwner, entry.fallback);
  return { state: entry.fallback, assetAlias: `${targetOwner}#${entry.alias}` };
};

export const preparePaletteEntry = (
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
  voxels: BrickField,
  states: readonly GridState[],
  customTags: ReadonlyMap<number, string>,
): readonly StructureCustomPlacement[] => {
  const [w, , d] = size;
  const placements: StructureCustomPlacement[] = [];
  for (const [idx, alias] of [...customTags].sort(([a], [b]) => a - b)) {
    const state = states[readCell(voxels, idx)]!;
    placements.push({
      x: idx % w,
      y: Math.floor(idx / (w * d)),
      z: Math.floor(idx / w) % d,
      assetAlias: alias,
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
  voxels: state.voxels,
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
  chimneyCount: state.shafts.length,
  semanticStats: Object.freeze({ ...state.stats }),
  ...(interiors && interiors.length > 0 ? { interiors } : {}),
});
