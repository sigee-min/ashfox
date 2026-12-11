import assert from 'node:assert/strict';
import type { Quat } from '../../src/animation/contract';
import { quatAngleDeg } from '../../src/animation/quat';
import { buildObbFromBasisPoints, type AuditObb } from '../../src/audit/model/primObb';
import type { EntityId, Vec3 } from '../../src/model/identity';
import type { BoneNode } from '../../src/model/scene';

export const EPS = 1e-9;
export const QUARTER_TURN_Z: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
export const IDENTITY: Quat = [0, 0, 0, 1];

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
