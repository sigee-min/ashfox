import { reflectState, turnState, type BlockState } from '../../../project/structure/block';
import type {
  BlockRotation,
  CardinalFacing,
  IntVec2,
  IntVec3,
  MirrorAxis,
} from '../../../project/structure/contract';
import { CLOCKWISE_FACING, isCardinal, transformFacing } from '../../../project/structure/facings';

// --- Frame transforms ---

export interface FrameTransform {
  readonly offset: IntVec3;
  readonly rotate: BlockRotation;
  readonly mirrorX: boolean;
}

export const IDENTITY_FRAME: FrameTransform = { offset: [0, 0, 0], rotate: 0, mirrorX: false };

export const applyFrameScalars = (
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

export const rotatePt = (pt: IntVec3, rotate: BlockRotation): IntVec3 =>
  applyLinear(pt, { ...IDENTITY_FRAME, rotate });

export const transformBlockState = (rawState: BlockState, frame: FrameTransform): BlockState => {
  const state = turnState(frame.mirrorX ? reflectState(rawState, 'x') : rawState, frame.rotate);
  if (!state.collision || (!frame.mirrorX && !frame.rotate)) return state;
  return { ...state, collision: transformCollision(state.collision, frame, 8) };
};
export const transformCollision = (
  boxes: NonNullable<BlockState['collision']>,
  frame: FrameTransform,
  origin: number,
): NonNullable<BlockState['collision']> => {
  const point = ([x, y, z]: IntVec3) =>
    applyFrameScalars(x - origin, y, z - origin, frame, [8, 0, 8]);
  return boxes.map(({ from, to }) => {
    const a = point(from),
      b = point(to);
    return {
      from: [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])],
      to: [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])],
    };
  });
};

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

/** The frame of a room's own cells: its bounds seen from the frame that names the room. */
export const roomFrame = (
  { from, to }: { readonly from: IntVec3; readonly to: IntVec3 },
  frame: FrameTransform,
): FrameTransform => {
  const [sx, , sz] = applyLinear([1, 0, 1], frame);
  return { ...frame, offset: [(sx < 0 ? to : from)[0], from[1], (sz < 0 ? to : from)[2]] };
};

/** A cell frame read as a point frame: a reversed axis starts at the far face of its first cell. */
export const pointFrame = (frame: FrameTransform): FrameTransform => {
  const [sx, , sz] = applyLinear([1, 0, 1], frame);
  const [x, y, z] = frame.offset;
  return { ...frame, offset: [x + Number(sx < 0), y, z + Number(sz < 0)] };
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
