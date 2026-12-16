import assert from 'node:assert/strict';
import { isRewardedAngledPart } from '../../src/audit/model/craftFloor';
import type { AuditObb } from '../../src/audit/model/primObb';

const wedge = (nodeId: string, jointRole: AuditObb['jointRole']): AuditObb => ({
  nodeId,
  parentId: 'joint',
  jointRole,
  primKind: 'wedge',
  center: [0, 0, 0],
  half: [1, 1, 1],
  ax: [1, 0, 0],
  ay: [0, 1, 0],
  az: [0, 0, 1],
  corners: [],
  aabbMin: [-1, -1, -1],
  aabbMax: [1, 1, 1],
  volume: 8,
  angled: true,
  isPlane: false,
  solidPlane: false,
  opaque: true,
});

for (const name of [
  'armor_plate',
  'axe_head',
  'spearhead',
  'chest_armor',
  'ShoulderPad',
  'horn2',
  'forearm_l',
  'muzzle',
  'finger',
  'head/muzzle',
]) {
  for (const role of ['prop', 'wing', 'head', 'chest', 'upper_limb'] as const) {
    const part = wedge(name, role);
    assert.equal(isRewardedAngledPart(part), true, name);
    assert.equal(isRewardedAngledPart({ ...part, angled: false }), false, name);
  }
}
