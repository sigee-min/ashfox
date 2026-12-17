import { freeze } from '../../../immutable';
import { cross3, dot3 } from '../../../math/vec3';
import { isSignedAxisVector } from '../../../model';
import type { Transform } from '../../../model/scene';
import { canonicalQuaternionFromEuler } from '../../../model/transform';
import { assetExactNumber, safeExactQuotient, type AssetExactNumber } from './value';

// ── Exact signed affine frames ───────────────────────────────────────────────────────────────

export type AssetSignedCoordinate = -1 | 0 | 1;
export type AssetSignedAxis = readonly [
  AssetSignedCoordinate,
  AssetSignedCoordinate,
  AssetSignedCoordinate,
];
export type AssetExactUnitVector = readonly [AssetExactNumber, AssetExactNumber, AssetExactNumber];

export interface AssetExactFrame {
  readonly origin: AssetExactUnitVector;
  readonly xAxis: AssetSignedAxis;
  readonly yAxis: AssetSignedAxis;
  readonly zAxis: AssetSignedAxis;
  readonly determinant: -1 | 1;
}

const MAX_FRAME_INTEGER_BITS = 512;

const integerBits = (value: bigint): number => {
  const absolute = value < 0n ? -value : value;
  return absolute === 0n ? 1 : absolute.toString(2).length;
};

const normalizedExactUnit = (value: unknown): value is AssetExactNumber => {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<AssetExactNumber>;
  if (
    typeof candidate.numerator !== 'bigint' ||
    typeof candidate.denominator !== 'bigint' ||
    candidate.unit !== 'unit' ||
    candidate.denominator <= 0n ||
    integerBits(candidate.numerator) > MAX_FRAME_INTEGER_BITS ||
    integerBits(candidate.denominator) > MAX_FRAME_INTEGER_BITS
  ) {
    return false;
  }
  const normalized = assetExactNumber(candidate.numerator, candidate.denominator, 'unit');
  return (
    normalized.numerator === candidate.numerator && normalized.denominator === candidate.denominator
  );
};

const signedCoord = (value: number): AssetSignedCoordinate | null =>
  value === -1 || value === 0 || value === 1 ? value : null;

const sameAxis = (left: AssetSignedAxis, right: AssetSignedAxis): boolean =>
  left.every((value, index) => value === right[index]);

const frameDeterminant = (
  xAxis: AssetSignedAxis,
  yAxis: AssetSignedAxis,
  zAxis: AssetSignedAxis,
): -1 | 1 | null => {
  const values = cross3(xAxis, yAxis);
  const x = signedCoord(values[0]);
  const y = signedCoord(values[1]);
  const z = signedCoord(values[2]);
  if (x === null || y === null || z === null) return null;
  const crossed: AssetSignedAxis = freeze([x, y, z]);
  if (sameAxis(crossed, zAxis)) return 1;
  const negated: AssetSignedAxis = freeze([
    -zAxis[0] as AssetSignedCoordinate,
    -zAxis[1] as AssetSignedCoordinate,
    -zAxis[2] as AssetSignedCoordinate,
  ]);
  return sameAxis(crossed, negated) ? -1 : null;
};

export const isAssetExactFrame = (value: unknown): value is AssetExactFrame => {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Partial<AssetExactFrame>;
  if (
    !Array.isArray(frame.origin) ||
    frame.origin.length !== 3 ||
    !frame.origin.every(normalizedExactUnit) ||
    !Array.isArray(frame.xAxis) ||
    !isSignedAxisVector(frame.xAxis) ||
    !Array.isArray(frame.yAxis) ||
    !isSignedAxisVector(frame.yAxis) ||
    !Array.isArray(frame.zAxis) ||
    !isSignedAxisVector(frame.zAxis) ||
    (frame.determinant !== -1 && frame.determinant !== 1)
  ) {
    return false;
  }
  return (
    dot3(frame.xAxis, frame.xAxis) === 1 &&
    dot3(frame.yAxis, frame.yAxis) === 1 &&
    dot3(frame.zAxis, frame.zAxis) === 1 &&
    dot3(frame.xAxis, frame.yAxis) === 0 &&
    dot3(frame.xAxis, frame.zAxis) === 0 &&
    dot3(frame.yAxis, frame.zAxis) === 0 &&
    frameDeterminant(frame.xAxis, frame.yAxis, frame.zAxis) === frame.determinant
  );
};

const addUnit = (left: AssetExactNumber, right: AssetExactNumber): AssetExactNumber =>
  assetExactNumber(
    left.numerator * right.denominator + right.numerator * left.denominator,
    left.denominator * right.denominator,
    'unit',
  );

const scaleUnit = (value: AssetExactNumber, factor: AssetSignedCoordinate): AssetExactNumber =>
  assetExactNumber(value.numerator * BigInt(factor), value.denominator, 'unit');

const transformFrameVector = (
  frame: AssetExactFrame,
  value: AssetExactUnitVector,
): AssetExactUnitVector => {
  const row = (r: 0 | 1 | 2): AssetExactNumber =>
    addUnit(
      addUnit(scaleUnit(value[0], frame.xAxis[r]!), scaleUnit(value[1], frame.yAxis[r]!)),
      scaleUnit(value[2], frame.zAxis[r]!),
    );
  return freeze([row(0), row(1), row(2)]);
};

const transformFrameAxis = (
  frame: AssetExactFrame,
  axis: AssetSignedAxis,
): AssetSignedAxis | null => {
  const r0 = signedCoord(
    frame.xAxis[0] * axis[0] + frame.yAxis[0] * axis[1] + frame.zAxis[0] * axis[2],
  );
  const r1 = signedCoord(
    frame.xAxis[1] * axis[0] + frame.yAxis[1] * axis[1] + frame.zAxis[1] * axis[2],
  );
  const r2 = signedCoord(
    frame.xAxis[2] * axis[0] + frame.yAxis[2] * axis[1] + frame.zAxis[2] * axis[2],
  );
  return r0 === null || r1 === null || r2 === null ? null : freeze([r0, r1, r2]);
};

const createExactFrame = (
  origin: AssetExactUnitVector,
  xAxis: AssetSignedAxis,
  yAxis: AssetSignedAxis,
  zAxis: AssetSignedAxis,
): AssetExactFrame | null => {
  const sign = frameDeterminant(xAxis, yAxis, zAxis);
  if (sign === null) return null;
  const frame = freeze({
    origin: freeze([...origin]) as AssetExactUnitVector,
    xAxis,
    yAxis,
    zAxis,
    determinant: sign,
  });
  return isAssetExactFrame(frame) ? frame : null;
};

export const identityTypedFrame = (): AssetExactFrame =>
  freeze({
    origin: freeze([
      assetExactNumber(0n, 1n, 'unit'),
      assetExactNumber(0n, 1n, 'unit'),
      assetExactNumber(0n, 1n, 'unit'),
    ]),
    xAxis: freeze([1, 0, 0]),
    yAxis: freeze([0, 1, 0]),
    zAxis: freeze([0, 0, 1]),
    determinant: 1,
  });

export const composeAssetFrames = (
  parent: AssetExactFrame,
  local: AssetExactFrame,
): AssetExactFrame | null => {
  if (!isAssetExactFrame(parent) || !isAssetExactFrame(local)) return null;
  try {
    const offset = transformFrameVector(parent, local.origin);
    const xAxis = transformFrameAxis(parent, local.xAxis);
    const yAxis = transformFrameAxis(parent, local.yAxis);
    const zAxis = transformFrameAxis(parent, local.zAxis);
    if (xAxis === null || yAxis === null || zAxis === null) return null;
    return createExactFrame(
      freeze([
        addUnit(parent.origin[0], offset[0]),
        addUnit(parent.origin[1], offset[1]),
        addUnit(parent.origin[2], offset[2]),
      ]),
      xAxis,
      yAxis,
      zAxis,
    );
  } catch {
    return null;
  }
};

export const invertAssetFrame = (frame: AssetExactFrame): AssetExactFrame | null => {
  if (!isAssetExactFrame(frame)) return null;
  try {
    const xAxis = freeze([frame.xAxis[0], frame.yAxis[0], frame.zAxis[0]]) as AssetSignedAxis;
    const yAxis = freeze([frame.xAxis[1], frame.yAxis[1], frame.zAxis[1]]) as AssetSignedAxis;
    const zAxis = freeze([frame.xAxis[2], frame.yAxis[2], frame.zAxis[2]]) as AssetSignedAxis;
    const basis = createExactFrame(identityTypedFrame().origin, xAxis, yAxis, zAxis);
    if (basis === null) return null;
    const translated = transformFrameVector(basis, frame.origin);
    return createExactFrame(
      freeze([
        scaleUnit(translated[0], -1),
        scaleUnit(translated[1], -1),
        scaleUnit(translated[2], -1),
      ]),
      xAxis,
      yAxis,
      zAxis,
    );
  } catch {
    return null;
  }
};

type Matrix3 = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];

const degreesRounded = (radians: number): number => {
  const value = (radians * 180) / Math.PI;
  const nearest = Math.round(value);
  if (Math.abs(value - nearest) <= 0.000000001) return nearest === 0 ? 0 : nearest;
  return Math.abs(value) <= 0.000000001 ? 0 : value;
};

const eulerFromProperMatrix = (matrix: Matrix3): readonly [number, number, number] => {
  const sineY = Math.max(-1, Math.min(1, matrix[0][2]));
  const y = Math.asin(sineY);
  const cosineY = Math.cos(y);
  let x: number;
  let z: number;
  if (Math.abs(cosineY) > 0.0000001) {
    x = Math.atan2(-matrix[1][2], matrix[2][2]);
    z = Math.atan2(-matrix[0][1], matrix[0][0]);
  } else if (sineY >= 0) {
    x = Math.atan2(matrix[1][0], matrix[1][1]);
    z = 0;
  } else {
    x = Math.atan2(-matrix[1][0], matrix[1][1]);
    z = 0;
  }
  return freeze([degreesRounded(x), degreesRounded(y), degreesRounded(z)]);
};

const properMatrixMatchesEuler = (
  proper: Matrix3,
  rotation: readonly [number, number, number],
): boolean => {
  const [x, y, z, w] = canonicalQuaternionFromEuler(rotation);
  const actual: Matrix3 = [
    [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
  ];
  return actual.every((row, r) => row.every((v, c) => Math.abs(v - proper[r]![c]!) <= 0.0000001));
};

export const lowerAssetFrameToBoneTransform = (
  frame: AssetExactFrame,
): Readonly<Transform> | null => {
  if (!isAssetExactFrame(frame)) return null;
  try {
    const x = safeExactQuotient(frame.origin[0]);
    const y = safeExactQuotient(frame.origin[1]);
    const z = safeExactQuotient(frame.origin[2]);
    if (x === null || y === null || z === null) return null;
    const s0 = frame.determinant === -1 ? -1 : 1;
    const proper: Matrix3 = freeze([
      freeze([frame.xAxis[0] * s0, frame.yAxis[0], frame.zAxis[0]]),
      freeze([frame.xAxis[1] * s0, frame.yAxis[1], frame.zAxis[1]]),
      freeze([frame.xAxis[2] * s0, frame.yAxis[2], frame.zAxis[2]]),
    ]);
    const rotation = eulerFromProperMatrix(proper);
    if (!properMatrixMatchesEuler(proper, rotation)) return null;
    return freeze({
      position: freeze([0, 0, 0] as const),
      rotation,
      scale: freeze([s0, 1, 1] as const),
      pivot: freeze([x, y, z] as const),
    });
  } catch {
    return null;
  }
};
