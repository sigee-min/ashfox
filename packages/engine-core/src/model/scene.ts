import type { JointBinding } from '../model/joint';
import { add3 } from '../math/vec3';
import type { AssetId, EntityId, UvRect, Vec2, Vec3 } from './identity';

export interface Transform {
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  pivot: Vec3;
}

interface NodeBase {
  collision?: import('./identity').CollisionBoxes;
  id: EntityId;
  name: string;
  parentId: EntityId | null;
  transform: Transform;
  visible: boolean;
  tags?: readonly string[];
}

export interface BoneNode extends NodeBase, JointBinding {
  kind: 'bone';
  readonly limits?: import('../animation/contract').JointLimits;
  /** Compiler-owned signed frame used to validate every target exporter. */
  canonicalFrame?: Readonly<{
    readonly origin: Vec3;
    readonly xAxis: Vec3;
    readonly yAxis: Vec3;
    readonly zAxis: Vec3;
    readonly determinant: -1 | 1;
    readonly rotation: Vec3;
  }>;
}

type CanonicalBoneFrame = NonNullable<BoneNode['canonicalFrame']>;
const sealedCanonicalFrames = new WeakMap<object, CanonicalBoneFrame>();

/** Seal an authored frame snapshot so a later structural clone or axis edit
 * cannot become a second transform authority. */
export const sealCanonicalBoneFrame = (bone: BoneNode): void => {
  if (bone.canonicalFrame === undefined) return;
  const frame = bone.canonicalFrame;
  sealedCanonicalFrames.set(
    bone,
    Object.freeze({
      origin: Object.freeze([...frame.origin]) as Vec3,
      xAxis: Object.freeze([...frame.xAxis]) as Vec3,
      yAxis: Object.freeze([...frame.yAxis]) as Vec3,
      zAxis: Object.freeze([...frame.zAxis]) as Vec3,
      determinant: frame.determinant,
      rotation: Object.freeze([...frame.rotation]) as Vec3,
    }),
  );
};

const crossAxis = (left: readonly number[], right: readonly number[]): [number, number, number] => [
  left[1]! * right[2]! - left[2]! * right[1]!,
  left[2]! * right[0]! - left[0]! * right[2]!,
  left[0]! * right[1]! - left[1]! * right[0]!,
];

export const isSignedAxisVector = (value: readonly number[]): boolean =>
  value.length === 3 &&
  value.every((entry) => entry === -1 || entry === 0 || entry === 1) &&
  value.filter((entry) => entry !== 0).length === 1;

/** All target exporters use this as a fail-closed frame contract. */
export const isCanonicalBoneFrame = (
  frame: BoneNode['canonicalFrame'],
): frame is NonNullable<BoneNode['canonicalFrame']> =>
  frame !== undefined &&
  isSignedAxisVector(frame.xAxis) &&
  isSignedAxisVector(frame.yAxis) &&
  isSignedAxisVector(frame.zAxis) &&
  crossAxis(frame.xAxis, frame.yAxis).every(
    (value, index) =>
      value === (frame.determinant === 1 ? frame.zAxis[index] : -frame.zAxis[index]!),
  ) &&
  (frame.determinant === 1 || frame.determinant === -1);

export const boneTransformMatchesCanonicalFrame = (bone: BoneNode): boolean => {
  const frame = bone.canonicalFrame;
  const sealed = sealedCanonicalFrames.get(bone);
  if (frame === undefined || sealed === undefined || !isCanonicalBoneFrame(frame)) return false;
  const sameFrame = (left: CanonicalBoneFrame, right: CanonicalBoneFrame) =>
    left.determinant === right.determinant &&
    [left.origin, left.xAxis, left.yAxis, left.zAxis, left.rotation].every((axis, axisIndex) =>
      axis.every(
        (value, index) =>
          value ===
          [right.origin, right.xAxis, right.yAxis, right.zAxis, right.rotation][axisIndex]![index],
      ),
    );
  return (
    sameFrame(frame, sealed) &&
    frame.origin.every((value, index) => value === bone.transform.pivot[index]) &&
    frame.rotation.every((value, index) => value === bone.transform.rotation[index])
  );
};

export interface LocatorNode extends NodeBase {
  readonly patch?: {
    readonly slot: string;
    readonly key: string;
    readonly second: boolean;
    readonly texture: string;
    readonly rect: UvRect;
    readonly offset: Vec2;
  };
  kind: 'locator';
  ignoreInheritedScale?: boolean;
}

export const CUBE_FACE_DIRECTIONS = Object.freeze([
  'north',
  'south',
  'east',
  'west',
  'up',
  'down',
] as const);

export type CubeFaceDirection = (typeof CUBE_FACE_DIRECTIONS)[number];
type Axis = 0 | 1 | 2;
type Sign = -1 | 1;
type FaceAxes = readonly [Axis, Axis, Axis];

export interface CubeFaceFrame {
  readonly direction: CubeFaceDirection;
  readonly index: number;
  readonly bit: number;
  readonly opposite: CubeFaceDirection;
  /** Unsigned normal, U and V axis indices, in that order. */
  readonly axes: FaceAxes;
  readonly normalSign: Sign;
  readonly uSign: Sign;
  readonly vSign: Sign;
  readonly normal: Vec3;
  readonly uAxis: Vec3;
  readonly vAxis: Vec3;
  /** Lower-left, lower-right, upper-right, upper-left XYZ bound selectors. */
  readonly corners: readonly number[];
}

/** Build an immutable, total projection in the canonical face order. */
export const mapCubeFaces = <T>(
  project: (direction: CubeFaceDirection, index: number) => T,
): Readonly<Record<CubeFaceDirection, T>> =>
  Object.freeze(
    Object.fromEntries(CUBE_FACE_DIRECTIONS.map((dir, i) => [dir, project(dir, i)])) as Record<
      CubeFaceDirection,
      T
    >,
  );

const axisVector = (axis: Axis, sign: Sign): Vec3 => {
  const vector: [number, number, number] = [0, 0, 0];
  vector[axis] = sign;
  return Object.freeze(vector);
};

const faceCorners = (
  axes: FaceAxes,
  normalSign: Sign,
  uSign: Sign,
  vSign: Sign,
): readonly number[] => {
  const [normal, u, v] = axes;
  const corners: readonly (readonly [number, number])[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  return Object.freeze(
    corners.flatMap(([s, t]) => {
      const corner = [0, 0, 0];
      corner[normal] = normalSign === 1 ? 1 : 0;
      corner[u] = uSign === 1 ? s : 1 - s;
      corner[v] = vSign === 1 ? t : 1 - t;
      return corner;
    }),
  );
};

/** Only the outward normal and signed U tangent are authored. V = normal × U. */
const FACE_ORIENTATIONS = {
  north: [2, -1, 0, -1],
  south: [2, 1, 0, 1],
  east: [0, 1, 2, -1],
  west: [0, -1, 2, 1],
  up: [1, 1, 0, 1],
  down: [1, -1, 0, 1],
} as const satisfies Record<CubeFaceDirection, readonly [Axis, Sign, Axis, Sign]>;

const createFaceFrame = (direction: CubeFaceDirection, index: number): CubeFaceFrame => {
  const [n, normalSign, u, uSign] = FACE_ORIENTATIONS[direction];
  const v = (3 - n - u) as Axis;
  const vSign: Sign = (normalSign === uSign) === ((n + 1) % 3 === u) ? 1 : -1;
  const axes = Object.freeze([n, u, v] as const);
  const opposite = CUBE_FACE_DIRECTIONS.find((dir) => {
    const [axis, sign] = FACE_ORIENTATIONS[dir];
    return axis === n && sign !== normalSign;
  })!;
  return Object.freeze({
    direction,
    index,
    bit: 1 << index,
    opposite,
    axes,
    normalSign,
    uSign,
    vSign,
    normal: axisVector(n, normalSign),
    uAxis: axisVector(u, uSign),
    vAxis: axisVector(v, vSign),
    corners: faceCorners(axes, normalSign, uSign, vSign),
  });
};

/** Shared by mesh emission, AO, UV projection, skip masks and export occlusion. */
export const CUBE_FACE_FRAMES = mapCubeFaces(createFaceFrame);

type CubeFaceRotation = 0 | 90 | 180 | 270;

export interface CubeFace {
  enabled: boolean;
  textureId: AssetId | null;
  uv?: UvRect;
  rotation?: CubeFaceRotation;
  cullFace?: CubeFaceDirection;
  tintIndex?: number;
  materialInstance?: string;
}

export type CubeFaces = {
  readonly [TDirection in CubeFaceDirection]: CubeFace;
};

export const PLANE_FACE_DIRECTIONS = ['front', 'back'] as const;
export type PlaneFaceDirection = (typeof PLANE_FACE_DIRECTIONS)[number];
export type PlaneFaces = {
  readonly [TDirection in PlaneFaceDirection]: CubeFace;
};

interface CubeNodeBase extends NodeBase {
  kind: 'cube';
  inflate: number;
  mirror: boolean;
  boxUv: boolean;
  uvOffset?: Vec2;
  rescale?: boolean;
  shade?: boolean;
  lightEmission?: number;
  faces: CubeFaces;
}

/** The scene has one closed geometry authority per cube.  Axis boxes own
 * bounds; oriented boxes own their unrotated box plus the exact compiler
 * rotation.  A node can never carry both representations. */
export interface AxisCubeNode extends CubeNodeBase {
  geometryMode: 'axis-box';
  bounds: {
    from: Vec3;
    to: Vec3;
  };
  orientedBox?: never;
}

interface OrientedCubeNode extends CubeNodeBase {
  geometryMode: 'oriented-box';
  bounds?: never;
  orientedBox: Readonly<{
    unrotatedFrom: Vec3;
    unrotatedTo: Vec3;
    pivot: Vec3;
    rotation: Readonly<{
      axis: 'x' | 'y' | 'z';
      angle22_5Units: -2 | -1 | 1 | 2;
    }>;
    cornerDenominator: number;
    cornerNumerators: readonly (readonly [string, string, string])[];
    cornerDigest: string;
    faceChartDigest: string;
    coverProofDigest: string;
  }>;
}

export type CubeNode = AxisCubeNode | OrientedCubeNode;

export const cubeUnrotatedBounds = (
  cube: CubeNode,
): Readonly<{
  from: Vec3;
  to: Vec3;
}> =>
  cube.geometryMode === 'axis-box'
    ? cube.bounds
    : Object.freeze({ from: cube.orientedBox.unrotatedFrom, to: cube.orientedBox.unrotatedTo });

export const cubeGeometryPivot = (cube: CubeNode): Vec3 =>
  cube.geometryMode === 'axis-box' ? cube.transform.pivot : cube.orientedBox.pivot;

export const cubeGeometryRotation = (cube: CubeNode): Vec3 => {
  if (cube.geometryMode === 'axis-box') return cube.transform.rotation;
  const degrees = cube.orientedBox.rotation.angle22_5Units * 22.5;
  return cube.orientedBox.rotation.axis === 'x'
    ? [degrees, 0, 0]
    : cube.orientedBox.rotation.axis === 'y'
      ? [0, degrees, 0]
      : [0, 0, degrees];
};

/** Scene projection of one canonical charted plane. */
export interface PlaneNode extends NodeBase {
  kind: 'plane';
  /** Primitive-local width and height before the node transform. */
  size: Vec2;
  /** Canonical signed right-handed face chart frame; exporters must consume
   * these axes directly rather than reconstructing orientation from Euler angles. */
  basis: Readonly<{
    normal: Vec3;
    uAxis: Vec3;
    vAxis: Vec3;
    orientation: 'normal' | 'mirror-u' | 'mirror-v' | 'rotate-90';
  }>;
  sidedness: 'front' | 'double';
  /** Source-owned chart key used for plane coverage/export lineage.  Binary
   * alpha coverage remains an optional texture-raster detail. */
  coverageId: string;
  faces: PlaneFaces;
}

export interface TaperNode extends NodeBase {
  kind: 'taper';
  bounds: {
    from: Vec3;
    to: Vec3;
  };
  topScale: Vec2;
  axis: 'x' | 'y' | 'z';
  /** `topScale` applies at the `bounds.from` end of `axis` instead of `bounds.to` (set by the
   * x-mirror of an `axis = x` taper). */
  reversed?: true;
  inflate: number;
  mirror: boolean;
  faces: CubeFaces;
}

export interface WedgeNode extends NodeBase {
  kind: 'wedge';
  bounds: {
    from: Vec3;
    to: Vec3;
  };
  slope: 'north' | 'south' | 'east' | 'west';
  inflate: number;
  mirror: boolean;
  faces: CubeFaces;
}

export interface CylinderNode extends NodeBase {
  kind: 'cylinder';
  origin: Vec3;
  radius: number;
  radiusTop: number;
  height: number;
  sides: 6 | 8 | 12;
  axis: 'x' | 'y' | 'z';
  faces: CubeFaces;
}

export type SceneNode =
  BoneNode | CubeNode | PlaneNode | TaperNode | WedgeNode | CylinderNode | LocatorNode;

export interface SceneGraph {
  roots: readonly EntityId[];
  nodes: Readonly<Record<EntityId, SceneNode>>;
}

export const nodeOrigin = (node: SceneNode): Vec3 =>
  add3(node.transform.pivot, node.transform.position);
