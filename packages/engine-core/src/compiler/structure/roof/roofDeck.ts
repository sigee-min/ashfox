import type {
  RoofChimneySpec,
  RoofDormerSpec,
  RoofStyle,
  CardinalFacing,
  IntVec3,
  MirrorAxis,
  RoofPitch,
} from '../../../project/structure/contract';
import { type BlockState } from '../../../project/structure/block';
import { classifyFootprintCell, isFootprintCorner, rowInset, visitRoomPerimeter } from '../spatial';
import { defaultBlock, type BlockCatalog, type BlockRecord } from '../tiles';

export type VoxelSetter = (
  x: number,
  y: number,
  z: number,
  state: BlockState,
  assetAlias: string | null,
) => void;

export type VoxelCarver = (x: number, y: number, z: number) => void;

export type StateResolver = (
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

export interface RoofOpInput {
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

/** Opposite corners, with the optional cap over the top anchor. */
export interface ChimneyShaft {
  readonly base: IntVec3;
  readonly top: IntVec3;
  readonly capped: boolean;
}

export interface RoofEmitResult {
  readonly min: IntVec3;
  readonly max: IntVec3;
  readonly hasTrim: boolean;
  readonly dormerCount: number;
  readonly shafts: readonly ChimneyShaft[];
  readonly peakY: number;
}

export interface AbuttingGableEnds {
  readonly abutMin: boolean;
  readonly abutMax: boolean;
}

export interface RoofEnv {
  readonly op: RoofOpInput;
  readonly min: IntVec3;
  readonly max: IntVec3;
  readonly owner: string;
  readonly resolve: StateResolver;
  readonly put: VoxelSetter;
  readonly putKey: (x: number, y: number, z: number, key: string, target?: VoxelSetter) => void;
}

export const pitchStepY = (pitch: RoofPitch, level: number): number =>
  pitch === 'shallow' ? Math.floor(level / 2) : pitch === 'steep' ? level * 2 : level;

export const withStairFacing = (
  baseState: BlockState,
  facing: CardinalFacing,
  half: 'bottom' | 'top' = 'bottom',
): BlockState => ({ ...baseState, half, facing });

export const formOf = (access: RoofVoxelAccess, state: BlockState) =>
  access.blocks.get(state.block)?.value.form;

export const isStairOrSlab = (
  form: NonNullable<ReturnType<StateResolver>['definition']>['form'] | undefined,
) => form === 'stair' || form === 'slab';

export const toTopSlab = (state: BlockState): BlockState => ({
  ...state,
  properties: { ...state.properties, type: 'top' },
});

export const isBottomRoofBlock = (access: RoofVoxelAccess, state: BlockState): boolean =>
  formOf(access, state) === 'stair'
    ? state.half !== 'top'
    : formOf(access, state) === 'slab' && state.properties?.type !== 'top';

export const isTopStair = (access: RoofVoxelAccess, state: BlockState): boolean =>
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

export const makeEnv = (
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

export const emitFlatParapetRoof = (env: RoofEnv): void => {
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

export const emitCantileverRoof = (env: RoofEnv): void => {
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

export const emitArmoredBulkheadRoof = (env: RoofEnv): void => {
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
    const state =
      half === 'top' && ridge.definition?.form === 'slab' ? toTopSlab(ridge.state) : ridge.state;
    for (let x = x0; x <= x1; x += 1)
      for (let z = z0; z <= z1; z += 1) env.put(x, y, z, state, ridge.assetAlias);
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

export const emitHipPyramid = (env: RoofEnv, min: IntVec3, max: IntVec3): void => {
  const { pitch } = env.op;
  const half = Math.min(Math.ceil((max[0] - min[0] + 1) / 2), Math.ceil((max[2] - min[2] + 1) / 2));
  for (let level = 0; level < half; level += 1) {
    const y = min[1] + pitchStepY(pitch, level);
    const [x0, x1, z0, z1] = [min[0] + level, max[0] - level, min[2] + level, max[2] - level];
    if (y > max[1] || x0 > x1 || z0 > z1) break;
    if (level > 0 && pitchStepY(pitch, level) > pitchStepY(pitch, level - 1))
      emitHipRing(env, y - 1, x0, x1, z0, z1, 'top');
    emitHipRing(env, y, x0, x1, z0, z1);
    if (pitch === 'steep' && y < max[1] && x0 < x1 && z0 < z1)
      emitHipRing(env, y + 1, x0, x1, z0, z1);
  }
};

export const emitBattlementRing = (env: RoofEnv, octagonal: boolean, blockKey: string): void => {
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

export const emitSpireRoof = (env: RoofEnv, blocks: BlockCatalog): void => {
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
