import { stateParts, type BlockState } from '../../project/structure/block';
import type {
  CardinalFacing,
  DeckRoofStyle,
  IntVec3,
  MirrorAxis,
  RoofChimneySpec,
  RoofDormerSpec,
  RoofPitch,
  RoofStyle,
} from '../../project/structure/contract';
import { withBlockProperties } from '../../project/structure/state';
import type { StructureRoomMeta } from './contract';
import {
  classifyFootprintCell,
  DIRS4,
  isFootprintCorner,
  readFacing,
  rowInset,
  TURN_LEFT,
  TURN_RIGHT,
  visitRoomPerimeter,
} from './spatial';
import { defaultBlock, type BlockCatalog, type BlockRecord } from './tiles';
import { failEval } from './opsCore';

export type VoxelSetter = (
  x: number,
  y: number,
  z: number,
  state: BlockState,
  assetAlias: string | null,
) => void;

type VoxelCarver = (x: number, y: number, z: number) => void;

type StateResolver = (
  keyOrState: string,
  ownerPath: string,
  pos?: IntVec3,
) => {
  readonly definition: BlockRecord['value'] | undefined;
  readonly state: BlockState;
  readonly assetAlias: string | null;
};

export interface RoofVoxelAccess {
  readonly blocks: BlockCatalog;
  readonly canPlace: (
    x: number,
    y: number,
    z: number,
    kind: 'roof' | 'gable' | 'soffit',
  ) => boolean;
  readonly readVoxel: (x: number, y: number, z: number) => BlockState | null;
  readonly inBounds: (x: number, y: number, z: number) => boolean;
  readonly prevRoofMaxY: (x: number, z: number) => number;
  readonly isInsideRoom: (x: number, y: number, z: number) => boolean;
  readonly forcePut: VoxelSetter;
}

interface RoofOpInput {
  readonly blocks: BlockCatalog;
  readonly style: RoofStyle;
  readonly axis: MirrorAxis;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly overhang: number;
  readonly pitch: RoofPitch;
  readonly stair: string;
  readonly trim?: string;
  readonly ridge: string;
  readonly gable?: string;
  readonly underEave?: boolean;
  readonly battlement?: boolean;
  readonly access?: RoofVoxelAccess;
  readonly dormers?: readonly RoofDormerSpec[];
  readonly chimneys?: readonly RoofChimneySpec[];
}

interface RoofEmitResult {
  readonly min: IntVec3;
  readonly max: IntVec3;
  readonly hasTrim: boolean;
  readonly dormerCount: number;
  readonly chimneyCount: number;
  readonly chimneyTops: readonly IntVec3[];
  readonly peakY: number;
}

interface AbuttingGableEnds {
  readonly abutMin: boolean;
  readonly abutMax: boolean;
}

interface RoofEnv {
  readonly op: RoofOpInput;
  readonly min: IntVec3;
  readonly max: IntVec3;
  readonly owner: string;
  readonly resolve: StateResolver;
  readonly put: VoxelSetter;
  readonly putKey: (x: number, y: number, z: number, key: string, target?: VoxelSetter) => void;
}

const pitchStepY = (pitch: RoofPitch, level: number): number =>
  pitch === 'shallow' ? Math.floor(level / 2) : pitch === 'steep' ? level * 2 : level;

const withStairFacing = (
  baseState: BlockState,
  facing: CardinalFacing,
  half: 'bottom' | 'top' = 'bottom',
): BlockState => ({ ...baseState, half, facing });

const formOf = (access: RoofVoxelAccess, state: BlockState) =>
  access.blocks.get(state.block)?.value.form;

const isStairOrSlab = (
  form: NonNullable<ReturnType<StateResolver>['definition']>['form'] | undefined,
) => form === 'stair' || form === 'slab';

const toTopSlab = (state: BlockState): BlockState => ({
  ...state,
  properties: { ...state.properties, type: 'top' },
});

const isBottomRoofBlock = (access: RoofVoxelAccess, state: BlockState): boolean =>
  formOf(access, state) === 'stair'
    ? state.half !== 'top'
    : formOf(access, state) === 'slab' && state.properties?.type !== 'top';

const isTopStair = (access: RoofVoxelAccess, state: BlockState): boolean =>
  formOf(access, state) === 'stair' && state.half === 'top';

const inwardFacing = (
  x: number,
  z: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  skipCorners: boolean,
): CardinalFacing | null => {
  if (skipCorners && (x === x0 || x === x1) && (z === z0 || z === z1)) return null;
  if (z === z0) return 'south';
  if (z === z1) return 'north';
  if (x === x0) return 'east';
  return x === x1 ? 'west' : null;
};

const makeEnv = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
  owner: string,
  resolve: StateResolver,
  put: VoxelSetter,
): RoofEnv => ({
  op,
  min,
  max,
  owner,
  resolve,
  put,
  putKey: (x, y, z, key, target = put) => {
    const res = resolve(key, owner, [x, y, z]);
    target(x, y, z, res.state, res.assetAlias);
  },
});

const putInwardCoping = (
  env: RoofEnv,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing | null,
  key: string,
  fallbackKey: string,
): void => {
  const res = env.resolve(key, env.owner, [x, y, z]);
  if (facing && res.definition?.form === 'stair') {
    env.put(x, y, z, withStairFacing(res.state, facing), null);
    return;
  }
  env.putKey(x, y, z, facing ? key : fallbackKey);
};

// --- Deck roof styles ---

const isSkylightCell = (x: number, z: number, min: IntVec3, max: IntVec3): boolean => {
  const w = max[0] - min[0] + 1;
  const d = max[2] - min[2] + 1;
  if (w < 5 || d < 5) return false;
  const cx = Math.floor((min[0] + max[0]) / 2);
  const cz = Math.floor((min[2] + max[2]) / 2);
  const rx = w >= 8 ? 1 : 0;
  const rz = d >= 8 ? 1 : 0;
  return (
    x >= Math.max(min[0] + 2, cx - rx) &&
    x <= Math.min(max[0] - 2, cx + rx) &&
    z >= Math.max(min[2] + 2, cz - rz) &&
    z <= Math.min(max[2] - 2, cz + rz)
  );
};

const emitParapetDeckCell = (
  env: RoofEnv,
  x: number,
  y0: number,
  z: number,
  deckKey: string,
  skylight: BlockState,
): void => {
  if (isSkylightCell(x, z, env.min, env.max)) {
    env.put(x, y0, z, skylight, null);
    return;
  }
  const res = env.resolve(deckKey, env.owner, [x, y0, z]);
  const state =
    y0 + 1 <= env.max[1] && res.definition?.form === 'slab' ? toTopSlab(res.state) : res.state;
  env.put(x, y0, z, state, res.assetAlias);
};

const emitParapetRimAndMech = (env: RoofEnv, y0: number, deckKey: string): void => {
  const { op, min, max, put } = env;
  const rimKey = op.trim ?? deckKey;
  visitRoomPerimeter({ from: min, to: max, shape: 'rect' }, (x, z) => {
    const dir = inwardFacing(x, z, min[0], max[0], min[2], max[2], true);
    putInwardCoping(env, x, y0 + 1, z, dir, rimKey, deckKey);
    if (op.battlement && y0 + 2 <= max[1] && (!dir || (x + z) % 2 === 0))
      env.putKey(x, y0 + 2, z, op.ridge);
  });
  const [w, d] = [max[0] - min[0] + 1, max[2] - min[2] + 1];
  if (w < 6 || d < 6) return;
  const curb = defaultBlock(op.blocks, 'deck_curb');
  for (let dx = 0; dx < (w >= 8 ? 2 : 1); dx += 1)
    put(min[0] + 2 + dx, y0 + 1, min[2] + 2, curb, null);
  if (y0 + 2 <= max[1])
    put(min[0] + 2, y0 + 2, min[2] + 2, defaultBlock(op.blocks, 'metal_rail'), null);
};

const emitFlatParapetRoof = (env: RoofEnv): void => {
  const { op, min, max } = env;
  const y0 = min[1];
  const deckKey = op.gable ?? op.ridge;
  const skylight = defaultBlock(op.blocks, 'skylight');
  for (let z = min[2]; z <= max[2]; z += 1)
    for (let x = min[0]; x <= max[0]; x += 1) emitParapetDeckCell(env, x, y0, z, deckKey, skylight);
  if (y0 + 1 <= max[1]) emitParapetRimAndMech(env, y0, deckKey);
};

const emitCantileverFin = (env: RoofEnv, y: number, finKey: string): void => {
  const { op, min, max } = env;
  if (y > max[1] || max[0] - min[0] + 1 < 6 || max[2] - min[2] + 1 < 6) return;
  if (op.axis === 'x') {
    const cz = Math.floor((min[2] + max[2]) / 2);
    for (let x = min[0] + 1; x <= max[0] - 1; x += 1) env.putKey(x, y, cz, finKey);
    return;
  }
  const cx = Math.floor((min[0] + max[0]) / 2);
  for (let z = min[2] + 1; z <= max[2] - 1; z += 1) env.putKey(cx, y, z, finKey);
};

const emitCantileverRoof = (env: RoofEnv): void => {
  const { op, min, max } = env;
  const y0 = min[1];
  const inset = op.overhang > 0 && max[0] - min[0] >= 4 && max[2] - min[2] >= 4 ? 1 : 0;
  const neckKey = op.gable ?? op.ridge;
  for (let z = min[2] + inset; z <= max[2] - inset; z += 1)
    for (let x = min[0] + inset; x <= max[0] - inset; x += 1) env.putKey(x, y0, z, neckKey);
  if (y0 + 1 > max[1]) return;
  const edgeKey = op.trim ?? op.ridge;
  for (let z = min[2]; z <= max[2]; z += 1) {
    for (let x = min[0]; x <= max[0]; x += 1) {
      const onEdge = x === min[0] || x === max[0] || z === min[2] || z === max[2];
      env.putKey(x, y0 + 1, z, onEdge ? edgeKey : op.ridge);
    }
  }
  emitCantileverFin(env, y0 + 2, neckKey);
};

const emitArmorTier = (
  env: RoofEnv,
  y: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  slopeKey: string,
  deckKey: string,
): void => {
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (x !== x0 && x !== x1 && z !== z0 && z !== z1) env.putKey(x, y, z, deckKey);
      else
        putInwardCoping(env, x, y, z, inwardFacing(x, z, x0, x1, z0, z1, true), slopeKey, deckKey);
    }
  }
};

const emitArmoredBulkheadRoof = (env: RoofEnv): void => {
  const { op, min, max, put } = env;
  const deckKey = op.gable ?? op.ridge;
  emitArmorTier(env, min[1], min[0], max[0], min[2], max[2], op.stair, deckKey);
  const w = max[0] - min[0] + 1;
  const d = max[2] - min[2] + 1;
  if (min[1] + 1 > max[1] || w < 5 || d < 5) return;
  emitArmorTier(
    env,
    min[1] + 1,
    min[0] + 1,
    max[0] - 1,
    min[2] + 1,
    max[2] - 1,
    op.trim ?? op.stair,
    deckKey,
  );
  const y = min[1] + 2;
  if (y > max[1] || w < 6 || d < 6) return;
  const cx = Math.floor((min[0] + max[0]) / 2);
  const cz = Math.floor((min[2] + max[2]) / 2);
  const xSpan: readonly [number, number] = op.axis === 'x' ? [min[0] + 2, max[0] - 2] : [cx, cx];
  const zSpan: readonly [number, number] = op.axis === 'z' ? [min[2] + 2, max[2] - 2] : [cz, cz];
  for (let z = zSpan[0]; z <= zSpan[1]; z += 1)
    for (let x = xSpan[0]; x <= xSpan[1]; x += 1) env.putKey(x, y, z, op.ridge);
  const rail = defaultBlock(op.blocks, 'metal_rail');
  put(min[0] + 2, y, min[2] + 2, rail, null);
  if (y + 1 <= max[1]) put(min[0] + 2, y + 1, min[2] + 2, rail, null);
};

// --- Hip, battlement, and spire roof emitters ---

const emitHipRing = (
  env: RoofEnv,
  y: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  half: 'bottom' | 'top' = 'bottom',
): void => {
  if (x0 === x1 || z0 === z1) {
    const ridge = env.resolve(env.op.ridge, env.owner, [x0, y, z0]);
    for (let x = x0; x <= x1; x += 1)
      for (let z = z0; z <= z1; z += 1) env.put(x, y, z, ridge.state, ridge.assetAlias);
    return;
  }
  const { state: stair, assetAlias } = env.resolve(env.op.stair, env.owner, [x0, y, z0]);
  for (let x = x0; x <= x1; x += 1) {
    env.put(x, y, z0, withStairFacing(stair, 'south', half), assetAlias);
    env.put(x, y, z1, withStairFacing(stair, 'north', half), assetAlias);
  }
  for (let z = z0 + 1; z < z1; z += 1) {
    env.put(x0, y, z, withStairFacing(stair, 'east', half), assetAlias);
    env.put(x1, y, z, withStairFacing(stair, 'west', half), assetAlias);
  }
};

const emitHipPyramid = (env: RoofEnv, min: IntVec3, max: IntVec3): void => {
  const { pitch } = env.op;
  const half = Math.min(Math.ceil((max[0] - min[0] + 1) / 2), Math.ceil((max[2] - min[2] + 1) / 2));
  for (let level = 0; level < half; level += 1) {
    const y = min[1] + pitchStepY(pitch, level);
    const [x0, x1, z0, z1] = [min[0] + level, max[0] - level, min[2] + level, max[2] - level];
    if (y > max[1] || x0 > x1 || z0 > z1) break;
    if (level > 0 && pitchStepY(pitch, level) > pitchStepY(pitch, level - 1))
      emitHipRing(env, y - 1, x0, x1, z0, z1, 'top');
    emitHipRing(env, y, x0, x1, z0, z1);
    if (pitch === 'steep' && y + 1 <= max[1]) emitHipRing(env, y + 1, x0, x1, z0, z1);
  }
};

const emitBattlementRing = (env: RoofEnv, octagonal: boolean, blockKey: string): void => {
  const { min, max } = env;
  const shape = octagonal ? 'octagon' : 'rect';
  for (let z = min[2]; z <= max[2]; z += 1) {
    for (let x = min[0]; x <= max[0]; x += 1) {
      const role = classifyFootprintCell(x, z, min, max, shape);
      if (role === 'outside') continue;
      env.putKey(x, min[1], z, blockKey);
      if (
        role === 'perimeter' &&
        min[1] + 1 <= max[1] &&
        (isFootprintCorner(x, z, min, max, shape) || (x + z) % 2 === 0)
      )
        env.putKey(x, min[1] + 1, z, blockKey);
    }
  }
};

const emitSpireSupport = (
  innerMin: IntVec3,
  innerMax: IntVec3,
  emit: (x: number, z: number, outer: boolean) => void,
  z: number,
  dz: number,
  left: number,
  right: number,
): void => {
  const inset = rowInset(innerMin, innerMax, 'octagon', dz - 1);
  const start = innerMin[0] + inset;
  const end = innerMax[0] - inset;
  if (dz === 1) {
    for (let x = Math.max(left + 1, start); x <= Math.min(right - 1, end); x += 1)
      emit(x, z, false);
    return;
  }
  if (start > left) emit(start, z, false);
  if (end < right && end > start) emit(end, z, false);
};

const emitSpireCell = (
  env: RoofEnv,
  boxMin: IntVec3,
  boxMax: IntVec3,
  y: number,
  x: number,
  z: number,
  outer: boolean,
  isTop: boolean,
  solidKey: string,
): void => {
  const facing =
    isTop && outer ? inwardFacing(x, z, boxMin[0], boxMax[0], boxMin[2], boxMax[2], false) : null;
  if (facing) {
    const { state: stair, assetAlias } = env.resolve(env.op.stair, env.owner, [x, y, z]);
    env.put(x, y, z, withStairFacing(stair, facing), assetAlias);
    return;
  }
  env.putKey(x, y, z, solidKey);
};

const emitSpireTierLayer = (
  env: RoofEnv,
  y: number,
  boxMin: IntVec3,
  boxMax: IntVec3,
  isTop: boolean,
  solidKey: string,
): void => {
  const innerMin: IntVec3 = [boxMin[0] + 1, y, boxMin[2] + 1];
  const innerMax: IntVec3 = [boxMax[0] - 1, y, boxMax[2] - 1];
  const emit = (x: number, z: number, outer: boolean) =>
    emitSpireCell(env, boxMin, boxMax, y, x, z, outer, isTop, solidKey);
  for (let z = boxMin[2]; z <= boxMax[2]; z += 1) {
    const dz = Math.min(z - boxMin[2], boxMax[2] - z);
    const inset = rowInset(boxMin, boxMax, 'octagon', dz);
    const [left, right] = [boxMin[0] + inset, boxMax[0] - inset];
    if (dz === 0) {
      for (let x = left; x <= right; x += 1) emit(x, z, true);
      continue;
    }
    emit(left, z, true);
    if (right - left > 1 && isTop) emitSpireSupport(innerMin, innerMax, emit, z, dz, left, right);
    if (right > left) emit(right, z, true);
  }
};

const emitSpireFinial = (env: RoofEnv, blocks: BlockCatalog, x: number, y: number, z: number) => {
  env.putKey(x, y, z, env.op.ridge);
  const light = { ...defaultBlock(blocks, 'pendant_light'), properties: { hanging: 'false' } };
  if (y + 2 <= env.max[1]) {
    env.put(x, y + 1, z, defaultBlock(blocks, 'finial_post'), null);
    env.put(x, y + 2, z, light, null);
  } else if (y + 1 <= env.max[1]) env.put(x, y + 1, z, light, null);
};

const spireTierHeight = (pitch: RoofPitch, level: number): number =>
  pitch === 'shallow' ? 1 : pitch === 'steep' || level < 2 ? 2 : 1;

const emitSpireRoof = (env: RoofEnv, blocks: BlockCatalog): void => {
  const { op, min, max } = env;
  const solidKey = op.gable ?? op.trim ?? op.ridge;
  const inset = op.battlement ? 1 : 0;
  if (op.battlement) emitBattlementRing(env, true, solidKey);
  let [x0, curY, z0] = [min[0] + inset, min[1] + inset, min[2] + inset];
  let [x1, z1] = [max[0] - inset, max[2] - inset];
  for (let level = 0; x0 <= x1 && z0 <= z1 && curY <= max[1]; level += 1) {
    if (x0 === x1 && z0 === z1) {
      emitSpireFinial(env, blocks, x0, curY, z0);
      break;
    }
    const tierH = spireTierHeight(op.pitch, level);
    for (let dy = 0; dy < tierH && curY + dy <= max[1]; dy += 1)
      emitSpireTierLayer(
        env,
        curY + dy,
        [x0, curY, z0],
        [x1, curY, z1],
        dy === tierH - 1,
        solidKey,
      );
    curY += tierH;
    x0 += 1;
    x1 -= 1;
    z0 += 1;
    z1 -= 1;
  }
};

// --- Valley mitering, backing, and under-eave soffits ---

const resolveSolidRoofBacking = (env: RoofEnv): BlockState => {
  const { op, resolve, owner } = env;
  const derived = resolve(op.stair, owner, op.from).definition?.backing;
  if (derived) return { block: derived };
  if (op.gable) {
    const gableState = resolve(op.gable, owner, op.from);
    if (!isStairOrSlab(gableState.definition?.form)) return gableState.state;
  }
  const ridgeState = resolve(op.ridge, owner, op.from);
  return isStairOrSlab(ridgeState.definition?.form)
    ? defaultBlock(op.blocks, 'valley_plank')
    : ridgeState.state;
};

const miterOrthogonalStair = (
  access: RoofVoxelAccess,
  existing: BlockState,
  incoming: BlockState,
  mainStairName: string,
): BlockState | null => {
  const a = stateParts(existing);
  const b = stateParts(incoming);
  if (formOf(access, existing) !== 'stair' || formOf(access, incoming) !== 'stair') return null;
  if ((a.properties.half ?? 'bottom') !== (b.properties.half ?? 'bottom')) return null;
  const f1 = readFacing(a.properties);
  const f2 = readFacing(b.properties);
  const shape = f2 === TURN_LEFT[f1] ? 'inner_left' : f2 === TURN_RIGHT[f1] ? 'inner_right' : null;
  if (!shape) return null;
  const base =
    b.name === mainStairName && a.name !== mainStairName
      ? { ...existing, block: b.name }
      : existing;
  return withBlockProperties(base, { shape });
};

type Junction = readonly [number, number, number, number];

const priorMask = (access: RoofVoxelAccess, x: number, z: number, prevMax: number) => {
  let mask = Number.isFinite(prevMax) ? 1 : 0;
  for (let i = 0; i < DIRS4.length; i++) {
    const [dx, dz] = DIRS4[i]!;
    if (Number.isFinite(access.prevRoofMaxY(x + dx, z + dz))) mask |= 2 << i;
  }
  return mask;
};

const backCellBelow = (
  access: RoofVoxelAccess,
  backing: BlockState,
  x: number,
  y: number,
  z: number,
  minY: number,
): void => {
  if (!access.inBounds(x, y - 1, z) || access.isInsideRoom(x, y - 1, z)) return;
  const below = access.readVoxel(x, y - 1, z);
  if (y - 1 < minY) {
    if (below === null && DIRS4.some(([dx, dz]) => access.prevRoofMaxY(x + dx, z + dz) >= y - 1))
      access.forcePut(x, y - 1, z, backing, null);
    return;
  }
  if (below === null || isStairOrSlab(formOf(access, below)))
    access.forcePut(x, y - 1, z, backing, null);
};

const isValleyJunctionCell = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
): boolean => {
  const cur = access.readVoxel(x, y, z);
  if (!cur || !isBottomRoofBlock(access, cur) || formOf(access, cur) !== 'stair') return false;
  const f = readFacing(stateParts(cur).properties);
  for (const [dx, dz] of DIRS4) {
    const nb = access.readVoxel(x + dx, y, z + dz);
    if (!nb || formOf(access, nb) !== 'stair') continue;
    const np = stateParts(nb).properties;
    const nf = readFacing(np);
    if (np.half !== 'top' && (nf === TURN_LEFT[f] || nf === TURN_RIGHT[f])) return true;
  }
  return false;
};

interface ValleyState {
  readonly access: RoofVoxelAccess;
  readonly roofPut: VoxelSetter;
  readonly backing: BlockState;
  readonly mainStairName: string;
  readonly valleyMiters: IntVec3[];
  readonly junctions: Junction[];
}

const handleValleySameLevel = (
  vs: ValleyState,
  x: number,
  y: number,
  z: number,
  state: BlockState,
  alias: string | null,
): boolean => {
  const existing = vs.access.readVoxel(x, y, z);
  if (!existing) return false;
  const miter = miterOrthogonalStair(vs.access, existing, state, vs.mainStairName);
  if (miter) {
    vs.access.forcePut(x, y, z, miter, null);
    vs.valleyMiters.push([x, y, z]);
    return true;
  }
  if (
    isTopStair(vs.access, existing) &&
    isBottomRoofBlock(vs.access, state) &&
    !vs.access.isInsideRoom(x, y, z)
  ) {
    vs.access.forcePut(x, y, z, state, alias);
    return true;
  }
  return false;
};

const sealLowerOverlap = (
  vs: ValleyState,
  x: number,
  y: number,
  z: number,
  prevMax: number,
): void => {
  if (prevMax !== y + 1 || vs.access.isInsideRoom(x, y, z)) return;
  const cur = vs.access.readVoxel(x, y, z);
  const above = vs.access.readVoxel(x, y + 1, z);
  if (above && isBottomRoofBlock(vs.access, above) && (cur === null || isTopStair(vs.access, cur)))
    vs.access.forcePut(x, y, z, vs.backing, null);
};

const putValleyAware = (
  vs: ValleyState,
  x: number,
  y: number,
  z: number,
  state: BlockState,
  alias: string | null,
): void => {
  const prevMax = vs.access.prevRoofMaxY(x, z);
  if (prevMax <= y) {
    const mask = priorMask(vs.access, x, z, prevMax);
    if (mask) vs.junctions.push([x, y, z, mask]);
  }
  if (prevMax === y && handleValleySameLevel(vs, x, y, z, state, alias)) return;
  if (Number.isFinite(prevMax) && prevMax < y) {
    vs.roofPut(x, y, z, state, alias);
    const prevState = vs.access.readVoxel(x, prevMax, z);
    if (
      prevState &&
      isStairOrSlab(formOf(vs.access, prevState)) &&
      !vs.access.isInsideRoom(x, prevMax, z)
    )
      vs.access.forcePut(x, prevMax, z, vs.backing, null);
    return;
  }
  if (prevMax > y) {
    sealLowerOverlap(vs, x, y, z, prevMax);
    return;
  }
  vs.roofPut(x, y, z, state, alias);
};

const sealValleyCorners = (vs: ValleyState, minY: number): void => {
  for (const [vx, vy, vz] of vs.valleyMiters)
    backCellBelow(vs.access, vs.backing, vx, vy, vz, minY);
  const seal = (x: number, y: number, z: number) => {
    if (isValleyJunctionCell(vs.access, x, y, z))
      backCellBelow(vs.access, vs.backing, x, y, z, minY);
  };
  for (const [x, y, z, mask] of vs.junctions) {
    if (mask & 1) seal(x, y, z);
    for (let i = 0; i < DIRS4.length; i++) {
      if (!(mask & (2 << i))) continue;
      const [dx, dz] = DIRS4[i]!;
      seal(x + dx, y, z + dz);
    }
  }
};

const createValleyRoofSetter = (env: RoofEnv, roofPut: VoxelSetter) => {
  const access = env.op.access;
  if (!access || (env.op.style !== 'gable' && env.op.style !== 'hip')) {
    return { put: roofPut, sealValleys: () => undefined, sealDormerCell: () => undefined };
  }
  const vs: ValleyState = {
    access,
    roofPut,
    backing: resolveSolidRoofBacking(env),
    mainStairName: env.resolve(env.op.stair, env.owner, env.op.from).state.block,
    valleyMiters: [],
    junctions: [],
  };
  return {
    put: (x: number, y: number, z: number, s: BlockState, a: string | null) =>
      putValleyAware(vs, x, y, z, s, a),
    sealValleys: (minY: number) => sealValleyCorners(vs, minY),
    sealDormerCell: (x: number, y: number, z: number, minY: number) => {
      if (y - 1 < minY || access.isInsideRoom(x, y - 1, z)) return;
      const below = access.readVoxel(x, y - 1, z);
      if (below && isStairOrSlab(formOf(access, below)))
        access.forcePut(x, y - 1, z, vs.backing, null);
    },
  };
};

const emitEaveSoffit = (
  env: RoofEnv,
  put: VoxelSetter,
  key: string,
  x: number,
  ey: number,
  z: number,
  facing: CardinalFacing,
): void => {
  const { state, definition } = env.resolve(key, env.owner, [x, ey, z]);
  put(x, ey, z, definition?.form === 'stair' ? withStairFacing(state, facing, 'top') : state, null);
};

const emitUnderEaves = (env: RoofEnv, put: VoxelSetter): void => {
  const { op, min, max } = env;
  if (
    !op.underEave ||
    op.style === 'flat_parapet' ||
    (op.style === 'cantilever' && op.overhang === 0)
  )
    return;
  const ey = min[1] - 1;
  const key = op.trim ?? op.stair;
  if (op.style !== 'gable' || op.axis === 'z') {
    const inset = op.style === 'gable' ? 0 : 1;
    for (let z = min[2] + inset; z <= max[2] - inset; z += 1) {
      emitEaveSoffit(env, put, key, min[0], ey, z, 'east');
      emitEaveSoffit(env, put, key, max[0], ey, z, 'west');
    }
  }
  if (op.style !== 'gable' || op.axis === 'x') {
    for (let x = min[0]; x <= max[0]; x += 1) {
      emitEaveSoffit(env, put, key, x, ey, min[2], 'south');
      emitEaveSoffit(env, put, key, x, ey, max[2], 'north');
    }
  }
};

const emitRakeLevel = (
  op: RoofOpInput,
  put: VoxelSetter,
  u: number,
  y: number,
  a: number,
  b: number,
  level: number,
  stairState: BlockState,
  topRidge: BlockState | null,
): boolean => {
  const alongX = op.axis === 'x';
  const place = (v: number, s: BlockState) => put(alongX ? u : v, y - 1, alongX ? v : u, s, null);
  if (a === b) {
    if (topRidge) place(a, topRidge);
    return true;
  }
  if (op.pitch === 'shallow' && level % 2 === 1) {
    if (topRidge) {
      place(a, topRidge);
      place(b, topRidge);
    }
    return false;
  }
  place(a, withStairFacing(stairState, alongX ? 'north' : 'west', 'top'));
  place(b, withStairFacing(stairState, alongX ? 'south' : 'east', 'top'));
  return false;
};

const emitRakeSlice = (
  op: RoofOpInput,
  put: VoxelSetter,
  u: number,
  minY: number,
  maxY: number,
  minV: number,
  maxV: number,
  stairState: BlockState,
  topRidge: BlockState | null,
): void => {
  const half = Math.ceil((maxV - minV + 1) / 2);
  for (let level = 1; level < half; level += 1) {
    const y = minY + pitchStepY(op.pitch, level);
    if (y > maxY) break;
    if (emitRakeLevel(op, put, u, y, minV + level, maxV - level, level, stairState, topRidge))
      break;
  }
};

const emitGableRakeSoffits = (env: RoofEnv, put: VoxelSetter, abut: AbuttingGableEnds): void => {
  const { op, min, max } = env;
  if (!op.underEave || op.style !== 'gable' || op.overhang <= 0) return;
  const gableOffset = op.battlement ? Math.max(0, op.overhang - 1) : op.overhang;
  const alongX = op.axis === 'x';
  const [minU, maxU] = alongX ? [min[0], max[0]] : [min[2], max[2]];
  const [minV, maxV] = alongX ? [min[2], max[2]] : [min[0], max[0]];
  const [leftGable, rightGable] = [
    Math.min(maxU, minU + gableOffset),
    Math.max(minU, maxU - gableOffset),
  ];
  const stairState = env.resolve(op.trim ?? op.stair, env.owner, min).state;
  const ridge = env.resolve(op.ridge, env.owner, min);
  const topRidge = ridge.definition?.form === 'slab' ? toTopSlab(ridge.state) : null;
  for (let u = minU; u <= maxU; u += 1) {
    if ((u < leftGable && !abut.abutMin) || (u > rightGable && !abut.abutMax))
      emitRakeSlice(op, put, u, min[1], max[1], minV, maxV, stairState, topRidge);
  }
};

// --- Abutting gables & dormers ---

const detectAbuttingGableEnds = (
  op: RoofOpInput,
  min: IntVec3,
  max: IntVec3,
): AbuttingGableEnds => {
  const access = op.access;
  if (!access || op.style !== 'gable') return { abutMin: false, abutMax: false };
  const alongX = op.axis === 'x';
  const [minU, maxU] = alongX ? [min[0], max[0]] : [min[2], max[2]];
  const [minV, maxV] = alongX ? [min[2], max[2]] : [min[0], max[0]];
  const midV = Math.floor((minV + maxV) / 2);
  const even = (maxV - minV) % 2 === 1;
  const hits = (u: number, v: number) =>
    access.prevRoofMaxY(alongX ? u : v, alongX ? v : u) >= min[1];
  const check = (u: number, dir: number) =>
    hits(u, midV) ||
    hits(u + dir, midV) ||
    (even && (hits(u, midV + 1) || hits(u + dir, midV + 1)));
  return { abutMin: check(minU, -1), abutMax: check(maxU, 1) };
};

const backAbuttingColumn = (
  access: RoofVoxelAccess,
  x: number,
  y: number,
  z: number,
  minY: number,
  backing: BlockState,
): void => {
  for (let curY = y - 1; curY >= minY; curY -= 1) {
    if (!access.inBounds(x, curY, z) || access.isInsideRoom(x, curY, z)) break;
    const existing = access.readVoxel(x, curY, z);
    if (existing !== null && !isStairOrSlab(formOf(access, existing))) break;
    access.forcePut(x, curY, z, backing, null);
  }
};

const walkAbutInward = (
  env: RoofEnv,
  access: RoofVoxelAccess,
  uStart: number,
  dir: number,
  alongX: boolean,
  minY: number,
  backing: BlockState,
  vPos: number,
  y: number,
  state: BlockState,
  alias: string | null,
  isRidge: boolean,
): void => {
  for (let step = 1; step <= 12; step += 1) {
    const w = uStart + dir * step;
    const [wx, wz] = alongX ? [w, vPos] : [vPos, w];
    const prevMax = access.prevRoofMaxY(wx, wz);
    if (prevMax < minY || !access.inBounds(wx, y, wz)) break;
    if (isRidge ? access.readVoxel(wx, y, wz) !== null && prevMax >= y : prevMax > y) break;
    env.put(wx, y, wz, state, alias);
    backAbuttingColumn(access, wx, y, wz, minY, backing);
    if (!isRidge && prevMax === y) break;
  }
};

const extendAbutLevel = (
  env: RoofEnv,
  access: RoofVoxelAccess,
  uStart: number,
  dir: number,
  alongX: boolean,
  minY: number,
  backing: BlockState,
  stairState: BlockState,
  ridge: { readonly state: BlockState; readonly assetAlias: string | null },
  va: number,
  vb: number,
  y: number,
  level: number,
): boolean => {
  const [ax, az] = alongX ? [uStart, va] : [va, uStart];
  backAbuttingColumn(access, ax, y, az, minY, backing);
  if (va === vb) {
    walkAbutInward(
      env,
      access,
      uStart,
      dir,
      alongX,
      minY,
      backing,
      va,
      y,
      ridge.state,
      ridge.assetAlias,
      true,
    );
    return true;
  }
  const [bx, bz] = alongX ? [uStart, vb] : [vb, uStart];
  backAbuttingColumn(access, bx, y, bz, minY, backing);
  const useSlab = env.op.pitch === 'shallow' && level % 2 === 1;
  const [fA, fB]: readonly [CardinalFacing, CardinalFacing] = alongX
    ? ['south', 'north']
    : ['east', 'west'];
  walkAbutInward(
    env,
    access,
    uStart,
    dir,
    alongX,
    minY,
    backing,
    va,
    y,
    useSlab ? ridge.state : withStairFacing(stairState, fA),
    null,
    false,
  );
  walkAbutInward(
    env,
    access,
    uStart,
    dir,
    alongX,
    minY,
    backing,
    vb,
    y,
    useSlab ? ridge.state : withStairFacing(stairState, fB),
    null,
    false,
  );
  return false;
};

const extendOneAbuttingEnd = (
  env: RoofEnv,
  uStart: number,
  dir: number,
  min: IntVec3,
  max: IntVec3,
): void => {
  const access = env.op.access;
  if (!access) return;
  const alongX = env.op.axis === 'x';
  const [minV, maxV] = alongX ? [min[2], max[2]] : [min[0], max[0]];
  const half = Math.ceil((maxV - minV + 1) / 2);
  const backing = resolveSolidRoofBacking(env);
  const stairState = env.resolve(env.op.stair, env.owner, min).state;
  const ridge = env.resolve(env.op.ridge, env.owner, min);
  for (let level = 0; level < half; level += 1) {
    const y = min[1] + pitchStepY(env.op.pitch, level);
    if (y > max[1]) break;
    if (
      extendAbutLevel(
        env,
        access,
        uStart,
        dir,
        alongX,
        min[1],
        backing,
        stairState,
        ridge,
        minV + level,
        maxV - level,
        y,
        level,
      )
    )
      break;
  }
};

// --- Gable, dormer, chimney, and main entry ---

const emitGablePair = (
  env: RoofEnv,
  v: number,
  y: number,
  low: number,
  high: number,
  key: string,
  slab: boolean,
) => {
  const alongX = env.op.axis === 'x';
  const left: IntVec3 = alongX ? [v, y, low] : [low, y, v];
  if (low === high) {
    env.putKey(left[0], left[1], left[2], env.op.ridge);
    return;
  }
  const right: IntVec3 = alongX ? [v, y, high] : [high, y, v];
  const material = slab ? env.op.ridge : key;
  const a = env.resolve(material, env.owner, left).state;
  const b = env.resolve(material, env.owner, right).state;
  env.put(...left, slab ? a : withStairFacing(a, alongX ? 'south' : 'east'), null);
  env.put(...right, slab ? b : withStairFacing(b, alongX ? 'north' : 'west'), null);
};

const fillGableSpan = (
  env: RoofEnv,
  gablePut: VoxelSetter,
  fixed: number,
  y: number,
  a: number,
  b: number,
): void => {
  if (!env.op.gable) return;
  for (let i = a + 1; i <= b - 1; i += 1)
    env.putKey(
      env.op.axis === 'z' ? i : fixed,
      y,
      env.op.axis === 'z' ? fixed : i,
      env.op.gable,
      gablePut,
    );
};

const gableKeyAt = (
  op: RoofOpInput,
  abut: AbuttingGableEnds,
  fixed: number,
  minV: number,
  maxV: number,
): string =>
  (fixed === minV && !abut.abutMin) || (fixed === maxV && !abut.abutMax)
    ? (op.trim ?? op.stair)
    : op.stair;

const emitGableRow = (
  env: RoofEnv,
  min: IntVec3,
  max: IntVec3,
  abut: AbuttingGableEnds,
  gablePut: VoxelSetter,
  level: number,
  y: number,
): void => {
  const { op } = env;
  const [u, v] = op.axis === 'x' ? ([2, 0] as const) : ([0, 2] as const);
  const [low, high] = [min[u] + level, max[u] - level];
  const slab = op.pitch === 'shallow' && level % 2 === 1;
  const extra = op.pitch === 'steep' && y < max[1] && low < high;
  const off = op.battlement ? Math.max(0, op.overhang - 1) : op.overhang;
  const [front, back] = [Math.min(max[v], min[v] + off), Math.max(min[v], max[v] - off)];
  for (let fixed = min[v]; fixed <= max[v]; fixed += 1) {
    const key = gableKeyAt(op, abut, fixed, min[v], max[v]);
    emitGablePair(env, fixed, y, low, high, key, slab);
    if (extra) emitGablePair(env, fixed, y + 1, low, high, key, false);
    if (fixed !== front && fixed !== back) continue;
    fillGableSpan(env, gablePut, fixed, y, low, high);
    if (extra) fillGableSpan(env, gablePut, fixed, y + 1, low, high);
  }
};

const emitGable = (
  env: RoofEnv,
  min: IntVec3,
  max: IntVec3,
  abut: AbuttingGableEnds,
  gablePut: VoxelSetter,
): void => {
  const u = env.op.axis === 'x' ? 2 : 0;
  for (let level = 0; min[u] + level <= max[u] - level; level += 1) {
    const y = min[1] + pitchStepY(env.op.pitch, level);
    if (y > max[1]) break;
    emitGableRow(env, min, max, abut, gablePut, level, y);
  }
};

const extendDormerInward = (
  env: RoofEnv,
  x: number,
  y: number,
  z: number,
  alongX: boolean,
  sign: number,
  key: string,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  const { op, min, max } = env;
  const access = op.access;
  if (!access) return;
  for (let step = 1; step <= 3; step += 1) {
    const [ix, iz] = [alongX ? x : x + sign * step, alongX ? z + sign * step : z];
    const ok =
      ix >= min[0] &&
      ix <= max[0] &&
      iz >= min[2] &&
      iz <= max[2] &&
      access.inBounds(ix, y, iz) &&
      !access.isInsideRoom(ix, y, iz) &&
      access.readVoxel(ix, y, iz) === null;
    if (!ok) break;
    env.putKey(ix, y, iz, key);
    sealDormerCell(ix, y, iz, min[1]);
  }
};

const emitDormerCell = (
  env: RoofEnv,
  d: RoofDormerSpec,
  x: number,
  y: number,
  z: number,
  dy: number,
  isEdge: boolean,
  alongX: boolean,
  sign: number,
  carve: VoxelCarver,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  const { op, min } = env;
  const key = dy === d.height ? op.ridge : isEdge && d.width >= 3 ? (op.gable ?? op.ridge) : null;
  if (key !== null) {
    env.putKey(x, y, z, key);
    sealDormerCell(x, y, z, min[1]);
    if (dy === d.height || isEdge)
      extendDormerInward(env, x, y, z, alongX, sign, key, sealDormerCell);
    return;
  }
  if (d.windowBlock) {
    env.putKey(x, y, z, d.windowBlock);
    carve(alongX ? x : x + sign, y, alongX ? z + sign : z);
  } else carve(x, y, z);
};

const dormerDepth = (
  wall: CardinalFacing,
  min: IntVec3,
  max: IntVec3,
  overhang: number,
): number => {
  const base =
    wall === 'north' ? min[2] : wall === 'south' ? max[2] : wall === 'west' ? min[0] : max[0];
  return base + (wall === 'north' || wall === 'west' ? 1 : -1) * (overhang + 1);
};

const emitDormer = (
  env: RoofEnv,
  d: RoofDormerSpec,
  carve: VoxelCarver,
  sealDormerCell: (x: number, y: number, z: number, minY: number) => void,
): void => {
  const { op, min, max } = env;
  const alongX = d.wall === 'north' || d.wall === 'south';
  const centerU = Math.floor((alongX ? min[0] + max[0] : min[2] + max[2]) / 2) + d.offset;
  const startU = centerU - Math.floor(d.width / 2);
  const sign = d.wall === 'north' || d.wall === 'west' ? 1 : -1;
  const depth = dormerDepth(d.wall, min, max, op.overhang);
  for (let u = startU; u < startU + d.width; u += 1) {
    const isEdge = u === startU || u === startU + d.width - 1;
    for (let dy = 1; dy <= d.height; dy += 1) {
      emitDormerCell(
        env,
        d,
        alongX ? u : depth,
        min[1] + dy,
        alongX ? depth : u,
        dy,
        isEdge,
        alongX,
        sign,
        carve,
        sealDormerCell,
      );
    }
  }
};

const emitChimney = (
  env: RoofEnv,
  c: RoofChimneySpec,
  [cx, cz, baseY]: IntVec3,
  peakY: number,
): IntVec3 => {
  const topY = peakY + c.rise;
  for (let y = baseY; y <= topY; y += 1)
    for (let dx = 0; dx < c.width; dx += 1)
      for (let dz = 0; dz < c.width; dz += 1) env.putKey(cx + dx, y, cz + dz, c.block);
  if (c.cap)
    env.put(
      cx,
      topY + 1,
      cz,
      { ...defaultBlock(env.op.blocks, 'chimney_cap'), properties: { type: 'bottom' } },
      null,
    );
  return [cx, topY, cz];
};

const chimneyBounds = (
  c: RoofChimneySpec,
  min: IntVec3,
  max: IntVec3,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  owner: string,
): IntVec3 => {
  const room =
    c.room === undefined
      ? undefined
      : (rooms.get(c.room) ??
        failEval(owner, 'structure.unknown-room', `Unknown room "${c.room}"`));
  const [firstX, lastX] = [
    room ? room.from[0] + 1 : min[0] + 1,
    (room ? room.to[0] : max[0]) - c.width,
  ];
  const [firstZ, lastZ] = [
    room ? room.from[2] + 1 : min[2] + 1,
    (room ? room.to[2] : max[2]) - c.width,
  ];
  const cx =
    (c.corner === 'nw' || c.corner === 'sw'
      ? firstX
      : c.corner === 'center'
        ? Math.floor((firstX + lastX) / 2)
        : lastX) + c.offset[0];
  const cz =
    (c.corner === 'nw' || c.corner === 'ne'
      ? firstZ
      : c.corner === 'center'
        ? Math.floor((firstZ + lastZ) / 2)
        : lastZ) + c.offset[1];
  return [cx, cz, room ? room.from[1] + 1 : min[1]];
};

const DECK_EMITTERS: Readonly<Partial<Record<RoofStyle, (env: RoofEnv) => void>>> = {
  flat_parapet: emitFlatParapetRoof,
  cantilever: emitCantileverRoof,
  armored_bulkhead: emitArmoredBulkheadRoof,
} satisfies Record<DeckRoofStyle, (env: RoofEnv) => void>;

const emitSlopedBody = (env: RoofEnv, abut: AbuttingGableEnds, gablePut: VoxelSetter): void => {
  const { op, min, max } = env;
  const emitDeck = DECK_EMITTERS[op.style];
  if (emitDeck) return emitDeck(env);
  if (op.style === 'spire') {
    if (!op.access) throw new Error('Spire requires roof voxel access');
    return emitSpireRoof(env, op.access.blocks);
  }
  let sMin = min;
  let sMax = max;
  if (op.battlement && max[0] - min[0] >= 4 && max[2] - min[2] >= 4) {
    emitBattlementRing(env, false, op.gable ?? op.trim ?? op.ridge);
    sMin = [min[0] + 1, min[1] + 1, min[2] + 1];
    sMax = [max[0] - 1, max[1], max[2] - 1];
  }
  if (op.style === 'gable') {
    emitGable(env, sMin, sMax, abut, gablePut);
    const alongX = op.axis === 'x';
    const [minU, maxU] = alongX ? [sMin[0], sMax[0]] : [sMin[2], sMax[2]];
    if (abut.abutMin) extendOneAbuttingEnd(env, minU, -1, sMin, sMax);
    if (abut.abutMax) extendOneAbuttingEnd(env, maxU, 1, sMin, sMax);
  } else emitHipPyramid(env, sMin, sMax);
};

const resolveRoofBounds = (op: RoofOpInput, ownerPath: string, resolve: StateResolver) => {
  const min: IntVec3 = [
    Math.min(op.from[0], op.to[0]) - op.overhang,
    Math.min(op.from[1], op.to[1]),
    Math.min(op.from[2], op.to[2]) - op.overhang,
  ];
  const max: IntVec3 = [
    Math.max(op.from[0], op.to[0]) + op.overhang,
    Math.max(op.from[1], op.to[1]),
    Math.max(op.from[2], op.to[2]) + op.overhang,
  ];
  if (op.access && (!op.access.inBounds(...min) || !op.access.inBounds(max[0], min[1], max[2])))
    failEval(
      ownerPath,
      'structure.out-of-bounds',
      `Roof footprint (${min}) to (${max}) outside grid`,
    );
  resolve(op.stair, ownerPath, op.from);
  resolve(op.ridge, ownerPath, op.from);
  if (op.trim) resolve(op.trim, ownerPath, op.from);
  if (op.gable) resolve(op.gable, ownerPath, op.from);
  return { min, max };
};

const makeRoofWriter =
  (op: RoofOpInput, put: VoxelSetter, kind: 'roof' | 'gable' | 'soffit'): VoxelSetter =>
  (x, y, z, state, alias) => {
    if (kind === 'soffit' && (op.access ? !op.access.inBounds(x, y, z) : y < 0)) return;
    if (!op.access || op.access.canPlace(x, y, z, kind)) put(x, y, z, state, alias);
  };

export const emitRoof = (
  op: RoofOpInput,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  put: VoxelSetter,
  carve: VoxelCarver,
  resolve: StateResolver,
  ownerPath: string,
): RoofEmitResult => {
  const { min, max } = resolveRoofBounds(op, ownerPath, resolve);
  const chimneys = op.chimneys?.map((c) => ({
    c,
    bounds: chimneyBounds(c, min, max, rooms, ownerPath),
  }));
  const roofPut = makeRoofWriter(op, put, 'roof');
  const gablePut = makeRoofWriter(op, put, 'gable');
  const soffitPut = makeRoofWriter(op, put, 'soffit');
  const abut = detectAbuttingGableEnds(op, min, max);
  const baseEnv = makeEnv(op, min, max, ownerPath, resolve, put);
  const valley = createValleyRoofSetter(baseEnv, roofPut);
  let peakY = min[1];
  const trackPeak: VoxelSetter = (x, y, z, state, alias) => {
    peakY = Math.max(peakY, y);
    valley.put(x, y, z, state, alias);
  };
  emitSlopedBody(makeEnv(op, min, max, ownerPath, resolve, trackPeak), abut, gablePut);
  valley.sealValleys(min[1]);
  emitUnderEaves(baseEnv, soffitPut);
  emitGableRakeSoffits(baseEnv, soffitPut, abut);
  for (const d of op.dormers ?? []) emitDormer(baseEnv, d, carve, valley.sealDormerCell);
  const chimneyTops =
    chimneys?.map(({ c, bounds }) => emitChimney(baseEnv, c, bounds, peakY)) ?? [];
  return {
    min,
    max,
    hasTrim: Boolean(op.trim),
    dormerCount: op.dormers?.length ?? 0,
    chimneyCount: chimneyTops.length,
    chimneyTops,
    peakY,
  };
};
