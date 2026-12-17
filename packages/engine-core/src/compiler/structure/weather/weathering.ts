import { hash3d } from '../../../math/noise';
import type { AuthoredCanopyLobe } from '../../tree/crownLobes';
import type { AuthoredLimbSegment } from '../../tree/treeHierarchy';
import { defaultBlock } from '../tiles/catalog';
import type { BlockState } from '../../../project/structure/block';
import { emptyCell, type GridState } from '../tiles/blocks';
import type { StructureCatalog } from '../tiles/catalog';
import { visitRoomCorners } from '../ops/corners';
import { createOpeningPlan } from '../ops/openingPlan';
import { createRoomIndex, type RoomIndex } from '../ops/roomIndex';
import {
  STRUCTURE_BOUNDS_EXPECTED,
  StructureInputError,
  computeValidatedStructureVolume,
  type BlockRotation,
  type IntVec3,
  type MirrorAxis,
  type StructureOp,
  type ResolvedStructureUnit,
  type WeatheringRule,
} from '../../../project/structure/contract';
import type { InteriorRoomOp } from '../../../project/structure/interiorDef';
import { createLazyValue } from '../../../lazy';
import { reflectState, turnState } from '../../../project/structure/block';
import type {
  NbtSuspension,
  EvaluatedStructureResult,
  StructureFloorMeta,
  StructureSocketMeta,
} from '../contract';
import { buildWeatheringExclusions } from './exclusions';
import {
  isCustomTagged,
  replaceWithPreservedProps,
  type IndexedWeatheringContext,
  type WeatheringContext,
} from './weatherCtx';
import { applyExtraWeatheringRule } from './weatherRules';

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

export const failEval = (file: string, code: string, message: string): never => {
  throw new StructureInputError({
    code,
    file,
    pointer: 'build',
    expected: 'valid structure operation',
    actual: message,
  });
};

const resolveValidatedGridBounds = (
  rootPath: string,
  rawSize: IntVec3,
  originY: number,
): { readonly size: IntVec3; readonly volume: number } => {
  if (!Number.isSafeInteger(originY) || originY > 0) {
    throw new StructureInputError({
      code: 'structure.size',
      file: rootPath,
      pointer: 'build',
      expected: STRUCTURE_BOUNDS_EXPECTED,
      actual: `invalid subterranean originY ${originY}`,
    });
  }
  const size: IntVec3 = originY < 0 ? [rawSize[0], rawSize[1] - originY, rawSize[2]] : rawSize;
  const volume = computeValidatedStructureVolume(size);
  if (volume === null) {
    throw new StructureInputError({
      code: 'structure.size',
      file: rootPath,
      pointer: 'build',
      expected: STRUCTURE_BOUNDS_EXPECTED,
      actual: `(${size[0]}, ${size[1]}, ${size[2]}) with originY ${originY}`,
    });
  }
  return { size, volume };
};

export const createEvalState = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, ResolvedStructureUnit>,
  relative: (owner: string, specifier: string) => string,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  originY = 0,
): EvalState => {
  const root = units.get(rootPath)!;
  const { size, volume } = resolveValidatedGridBounds(rootPath, root.size!, originY);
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
    stats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  };
};

export const prepareWeightedPalette = (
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
  // Cumulative addition and successive subtraction can round differently
  // at a boundary. Preserve the original inclusive comparison inside that band.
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
    let low = 0;
    let high = options.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const limit = options[mid]!.limit;
      if (Math.abs(target - limit) <= tolerance || !Number.isFinite(target)) {
        return resolveBoundary(target);
      }
      if (target <= limit) high = mid;
      else low = mid + 1;
    }
    return options[low]!.material;
  };
};

const matchesBlock = (actualState: BlockState, targetState: BlockState): boolean =>
  actualState.block === targetState.block;

const tryReplaceVoxel = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
  target: BlockState,
  intoKey: string,
  prob: number,
  salt: number,
): void => {
  const [w, _h, d] = ctx.size;
  const v = ctx.voxels[(y * d + z) * w + x]!;
  if (v <= 0 || isCustomTagged(ctx, x, y, z)) return;
  const cur = ctx.states[v]!;
  if (!matchesBlock(cur, target)) return;

  const worldY = y - ctx.groundY;
  if (hash3d(x, worldY, z, ctx.seed + salt) < prob) {
    const into = ctx.resolve(intoKey, ctx.ownerPath, [x, worldY, z]);
    ctx.put(x, y, z, replaceWithPreservedProps(ctx.blocks, cur, into.state), into.assetAlias);
  }
};

const applyGroundMoss = (
  ctx: WeatheringContext,
  rule: Extract<WeatheringRule, { kind: 'ground_moss' }>,
): void => {
  const [w, h, d] = ctx.size;
  const target = ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state;
  ctx.resolve(rule.into, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  const maxY = Math.min(h - 1, ctx.groundY + rule.height);
  for (let y = ctx.groundY; y <= maxY; y += 1) {
    const prob = rule.rate * (1 - (y - ctx.groundY) / (rule.height + 1));
    for (let z = 0; z < d; z += 1) {
      for (let x = 0; x < w; x += 1) {
        tryReplaceVoxel(ctx, x, y, z, target, rule.into, prob, 11);
      }
    }
  }
};

const applyCornerQuoin = (
  ctx: WeatheringContext,
  rule: Extract<WeatheringRule, { kind: 'corner_quoin' }>,
): void => {
  const [w, _h, d] = ctx.size;
  const target = ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state;
  ctx.resolve(rule.corners, ctx.ownerPath, [0, 0, 0]);
  for (const room of ctx.rooms.values()) {
    visitRoomCorners(room, (cx, cz) => {
      for (let y = room.from[1]; y <= room.to[1]; y += 2) {
        const v = ctx.voxels[(y * d + cz) * w + cx]!;
        if (v <= 0 || isCustomTagged(ctx, cx, y, cz) || !matchesBlock(ctx.states[v]!, target))
          continue;
        const rep = ctx.resolve(rule.corners, ctx.ownerPath, [cx, y, cz]);
        ctx.put(cx, y, cz, rep.state, rep.assetAlias);
      }
    });
  }
};

const trySootCell = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
  rate: number,
): void => {
  const [w, h, d] = ctx.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return;
  const v = ctx.voxels[(y * d + z) * w + x]!;
  if (v <= 0 || isCustomTagged(ctx, x, y, z)) return;
  const name = ctx.states[v]!.block;
  if (!ctx.blocks.get(name)?.value.tags.includes('sootable')) return;
  if (hash3d(x, y, z, ctx.seed + 37) < rate)
    ctx.put(x, y, z, defaultBlock(ctx.blocks, 'soot'), null);
};

const applyChimneySoot = (
  ctx: WeatheringContext,
  rule: Extract<WeatheringRule, { kind: 'chimney_soot' }>,
): void => {
  if (rule.rate === 0) return;
  for (const [tx, ty, tz] of ctx.chimneyTops) {
    for (let dy = -rule.radius; dy <= 1; dy += 1) {
      for (let dz = -rule.radius; dz <= rule.radius; dz += 1) {
        for (let dx = -rule.radius; dx <= rule.radius; dx += 1) {
          trySootCell(ctx, tx + dx, ty + dy, tz + dz, rule.rate);
        }
      }
    }
  }
};

export const applyWeatheringRules = (
  ctx: WeatheringContext,
  rules: readonly WeatheringRule[],
): void => {
  const indexed: IndexedWeatheringContext = {
    ...ctx,
    exclusions: createLazyValue(() => buildWeatheringExclusions(ctx.size, ctx.rooms, ctx.openings)),
  };
  for (const rule of rules) {
    if (rule.kind === 'ground_moss') applyGroundMoss(ctx, rule);
    else if (rule.kind === 'corner_quoin') applyCornerQuoin(ctx, rule);
    else if (rule.kind === 'chimney_soot') applyChimneySoot(ctx, rule);
    else applyExtraWeatheringRule(indexed, rule);
  }
};

export interface FrameTransform {
  readonly offset: IntVec3;
  readonly rotate: BlockRotation;
  readonly mirrorX: boolean;
}

export const IDENTITY_FRAME: FrameTransform = {
  offset: [0, 0, 0],
  rotate: 0,
  mirrorX: false,
};

export const rotatePt = (pt: IntVec3, rotate: BlockRotation): IntVec3 =>
  applyLinear(pt, { ...IDENTITY_FRAME, rotate });

export const applyLinear = ([x, y, z]: IntVec3, frame: FrameTransform): IntVec3 =>
  applyFrameScalars(x, y, z, frame, IDENTITY_FRAME.offset);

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

export const applyFrame = (pt: IntVec3, frame: FrameTransform): IntVec3 =>
  applyFrameScalars(pt[0], pt[1], pt[2], frame);

export const applyFrameFloat = (
  pt: readonly [number, number, number],
  frame: FrameTransform,
): readonly [number, number, number] => applyFrameScalars(pt[0], pt[1], pt[2], frame);

export const transformBlockState = (rawState: BlockState, frame: FrameTransform): BlockState =>
  turnState(frame.mirrorX ? reflectState(rawState, 'x') : rawState, frame.rotate);

export const composeFrames = (outer: FrameTransform, inner: FrameTransform): FrameTransform => {
  const rawRotate = outer.mirrorX ? outer.rotate - inner.rotate : outer.rotate + inner.rotate;
  return {
    offset: applyFrame(inner.offset, outer),
    rotate: (((rawRotate % 360) + 360) % 360) as BlockRotation,
    mirrorX: outer.mirrorX !== inner.mirrorX,
  };
};

export const stepOffset = (axis: 'x' | 'y' | 'z', delta: number): IntVec3 =>
  axis === 'x' ? [delta, 0, 0] : axis === 'y' ? [0, delta, 0] : [0, 0, delta];

export const mirrorFrame = (axis: MirrorAxis, center: number): FrameTransform =>
  axis === 'x'
    ? { offset: [center * 2, 0, 0], rotate: 0, mirrorX: true }
    : { offset: [0, 0, center * 2], rotate: 180, mirrorX: true };

const regionLayer = (kind: RegionOp['op'], end: boolean): 'solid' | 'perimeter' | 'corners' => {
  if (kind === 'frame') return end ? 'perimeter' : 'corners';
  if (kind === 'walls' || (kind === 'hollow' && !end)) return 'perimeter';
  return 'solid';
};

const visitRegion = (
  kind: RegionOp['op'],
  [x0, y0, z0]: IntVec3,
  [x1, y1, z1]: IntVec3,
  visit: (x: number, y: number, z: number) => void,
): void => {
  // Endpoint strides visit coincident faces once and keep Y/Z/X write order.
  const xEnds = Math.max(1, x1 - x0);
  const zEnds = Math.max(1, z1 - z0);
  for (let y = y0; y <= y1; y++) {
    const layer = regionLayer(kind, y === y0 || y === y1);
    const dz = layer === 'corners' ? zEnds : 1;
    for (let z = z0; z <= z1; z += dz) {
      const fullRow = layer === 'solid' || (layer === 'perimeter' && (z === z0 || z === z1));
      const dx = fullRow ? 1 : xEnds;
      for (let x = x0; x <= x1; x += dx) visit(x, y, z);
    }
  }
};

const makeStateTransformer = (frame: FrameTransform): ((raw: BlockState) => BlockState) => {
  const cache = new Map<BlockState, BlockState>();
  return (raw: BlockState): BlockState => {
    let tx = cache.get(raw);
    if (tx === undefined) {
      tx = transformBlockState(raw, frame);
      cache.set(raw, tx);
    }
    return tx;
  };
};

type RegionOp = Extract<StructureOp, { op: 'box' | 'hollow' | 'walls' | 'frame' | 'carve' }>;
export interface PaletteResolution {
  readonly state: BlockState;
  readonly assetAlias: string | null;
}
export type PreparedPalette = PaletteResolution | ((pos: IntVec3) => PaletteResolution);
export const CARVED_AIR = Symbol('carved air');
export type VoxelWrite = BlockState | typeof CARVED_AIR;
type RegionPut = (pos: IntVec3, state: VoxelWrite, alias: string | null) => void;

const regionWriter = (
  op: RegionOp,
  frame: FrameTransform,
  prepare: (key: string) => PreparedPalette,
  put: RegionPut,
): ((pos: IntVec3) => void) => {
  if (op.op === 'carve') return (pos) => put(pos, CARVED_AIR, null);
  const material = prepare(op.block);
  if (typeof material !== 'function') {
    const transformed = transformBlockState(material.state, frame);
    return (pos) => put(pos, transformed, material.assetAlias);
  }
  const transform = makeStateTransformer(frame);
  return (pos) => {
    const resolved = material(pos);
    put(pos, transform(resolved.state), resolved.assetAlias);
  };
};

export const emitRegionOp = (
  op: RegionOp,
  fMin: IntVec3,
  fMax: IntVec3,
  frame: FrameTransform,
  prepare: (key: string) => PreparedPalette,
  put: RegionPut,
): void => {
  const min: IntVec3 = [
    Math.min(fMin[0], fMax[0]),
    Math.min(fMin[1], fMax[1]),
    Math.min(fMin[2], fMax[2]),
  ];
  const max: IntVec3 = [
    Math.max(fMin[0], fMax[0]),
    Math.max(fMin[1], fMax[1]),
    Math.max(fMin[2], fMax[2]),
  ];
  const write = regionWriter(op, frame, prepare, put);
  visitRegion(op.op, min, max, (x, y, z) => write(applyFrameScalars(x, y, z, frame)));
};
