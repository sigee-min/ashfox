import assert from 'node:assert/strict';
import type { Quat } from '../../src/animation/contract';
import { quatAngleDeg } from '../../src/animation/quat';
import { length3, normalize3, sub3 } from '../../src/math/vec3';
import { obbCornersAndBounds, type AuditObb } from '../../src/audit/model/geometry';
import type { EntityId, Vec3 } from '../../src/model/identity';
import type { BoneNode } from '../../src/model/scene';

export const EPS = 1e-9;
export const QUARTER_TURN_Z: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
export const IDENTITY: Quat = [0, 0, 0, 1];

export const buildObbFromBasisPoints = (
  nodeId: string,
  parentId: string | null,
  p000: Vec3,
  p100: Vec3,
  p010: Vec3,
  p001: Vec3,
  angled: boolean,
  isPlane: boolean,
  solidPlane: boolean,
  opaque: boolean,
): AuditObb => {
  const vx = sub3(p100, p000);
  const vy = sub3(p010, p000);
  const vz = sub3(p001, p000);
  const half: Vec3 = [length3(vx) * 0.5, length3(vy) * 0.5, length3(vz) * 0.5];
  const center: Vec3 = [
    p000[0] + (vx[0] + vy[0] + vz[0]) * 0.5,
    p000[1] + (vx[1] + vy[1] + vz[1]) * 0.5,
    p000[2] + (vx[2] + vy[2] + vz[2]) * 0.5,
  ];
  const { corners, aabbMin, aabbMax } = obbCornersAndBounds(p000, vx, vy, vz);
  return {
    nodeId,
    parentId,
    center,
    half,
    ax: normalize3(vx),
    ay: normalize3(vy),
    az: normalize3(vz),
    corners,
    aabbMin,
    aabbMax,
    volume: Math.max(0, half[0] * half[1] * half[2] * 8),
    angled,
    isPlane,
    solidPlane,
    opaque,
  };
};

export const box = (id: string, parentId: string | null, min: Vec3, max: Vec3): AuditObb =>
  buildObbFromBasisPoints(
    id,
    parentId,
    min,
    [max[0], min[1], min[2]],
    [min[0], max[1], min[2]],
    [min[0], min[1], max[2]],
    false,
    false,
    false,
    true,
  );

export const assertVecClose = (
  actual: readonly number[],
  expected: readonly number[],
  label: string,
) => {
  assert.equal(actual.length, expected.length, label);
  actual.forEach((v, i) =>
    assert.ok(Math.abs(v - expected[i]!) < EPS, `${label}[${i}]: ${v} != ${expected[i]}`),
  );
};

export const sortedCorners = (obb: AuditObb): number[][] =>
  obb.corners
    .map((c) => [...c].map((v) => Math.round(v * 1e6) / 1e6 || 0))
    .sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!);

export const makeBone = (id: string, rotation: Vec3 = [0, 0, 0]): BoneNode => ({
  id: id as EntityId,
  name: id,
  kind: 'bone',
  parentId: null,
  visible: true,
  transform: {
    position: [0, 0, 0],
    pivot: [0, 0, 0],
    rotation,
    scale: [1, 1, 1],
  },
});

export const assertQuatClose = (actual: Quat, expected: Quat, label: string, tolDeg = 1e-4) => {
  const angle = quatAngleDeg(actual, expected);
  assert.ok(angle <= tolDeg, `${label}: angle ${angle}deg > ${tolDeg}deg`);
};
