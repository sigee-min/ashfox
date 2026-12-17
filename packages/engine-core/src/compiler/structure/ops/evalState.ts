import { type AuthoredCanopyLobe } from '../tree/crownLobes';
import { type AuthoredLimbSegment } from '../tree/limbSample';
import { type FrameTransform } from './transform';
import { StructureInputError } from '../../../project/structure/contract';
import { hash3d } from '../../../math/noise';
import {
  AIR_STATE,
  stateKey,
  stateLiteral,
  type BlockState,
} from '../../../project/structure/block';
import {
  computeValidatedStructureVolume,
  STRUCTURE_BOUNDS_EXPECTED,
  type IntVec3,
  type ResolvedStructureUnit,
  type StructurePaletteEntry,
} from '../../../project/structure/contract';
import type { InteriorRoomOp } from '../../../project/structure/interiorDef';
import { publishReadonly } from '../../../readonlyBuffer';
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
} from '../contract';
import { failEval, visitRoomInteriorBoxes } from '../spatial';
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
export const CARVED_AIR = Symbol('carved air');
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

export const isEmptyWrite = (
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

export const putUnprotected = (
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
    return prepareWeightedPalette(entry.entries, state.seed, (block) =>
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
