import assert from 'node:assert/strict';
import { isRewardedAngledPart } from '../../src/audit/model/craftFloor';
import {
  isAppropriateWedgeName,
  isForbiddenWedgeName,
  partNameWords,
} from '../../src/audit/model/partRoles';
import type { AuditObb } from '../../src/audit/model/primObb';

// Role words match whole tokens, never substrings: armor is not arm, axe_head is an axe.
for (const name of [
  'armor_plate',
  'axe_head',
  'spearhead',
  'chest_armor',
  'ShoulderPad',
  'horn2',
]) {
  assert.equal(isAppropriateWedgeName(name), true, `${name} is an edged/armored role`);
}
assert.equal(isForbiddenWedgeName('armor_plate'), false, 'armor does not contain the arm role');
assert.equal(isForbiddenWedgeName('forearm_l'), true, 'forearm splits into fore + arm');
assert.equal(isForbiddenWedgeName('muzzle'), true);
assert.equal(isAppropriateWedgeName('finger'), false, 'finger does not contain the fin role');
assert.equal(isAppropriateWedgeName('muzzle'), false);
assert.deepEqual(partNameWords('spearhead'), ['spear', 'head']);

const wedge = (nodeId: string, parentId: string | null): AuditObb => ({
  nodeId,
  parentId,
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

assert.equal(isRewardedAngledPart(wedge('body/armor_plate', 'body')), true);
assert.equal(isRewardedAngledPart(wedge('hand_r/axe_head', 'hand_r')), true);
assert.equal(isRewardedAngledPart(wedge('arm_r/spearhead', 'arm_r')), true);
assert.equal(isRewardedAngledPart(wedge('head/muzzle', 'head')), false);
