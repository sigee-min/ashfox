import assert from 'node:assert/strict';
import { emitWindowAndDoorTrims } from '../../src/compiler/structure/trim/trimOpenings';
import {
  TrimProfileRegistry,
  resolveTrimProfile,
} from '../../src/compiler/structure/trim/trimProfile';
import { bareGrid, trimProbe } from '../support/trimprobe';

const customProfile = (headerAccent: boolean, headerDepth: number) => {
  const base = resolveTrimProfile('industrial');
  const opening = { ...base.slots.opening, headerAccent, headerDepth };
  return {
    ...base,
    arch: 'observatory',
    accentTile: 'copper_course',
    slots: { ...base.slots, opening },
  };
};

for (const enabled of [false, true]) {
  const profile = new TrimProfileRegistry([customProfile(enabled, 3)]).get('observatory');
  const grid = bareGrid([3, 3, 2], ['minecraft:stone']);
  grid.voxels.fill(1, 12, 15);
  const { t, boxes } = trimProbe({
    ...grid,
    openings: [{ kind: 'door', room: 'entry', wall: 'south', from: [0, 0, 0], to: [2, 1, 0] }],
  });
  emitWindowAndDoorTrims({ ...t, profile });
  const accents = boxes.filter((box) => box.tile === profile.accentTile);
  assert.equal(accents.length, enabled ? 1 : 0);
  if (enabled) {
    assert.equal(accents[0]!.from[2], 16 + 2.4);
    assert.equal(accents[0]!.to[2], 16 + 2.8);
  }
}

// Both gaps are positive until translated to the south/east wall.
const shallow = 1.4 + Number.EPSILON;
assert.throws(() => new TrimProfileRegistry([customProfile(true, shallow)]), /header accent/);
assert.doesNotThrow(() => new TrimProfileRegistry([customProfile(false, shallow)]));

const base = resolveTrimProfile('medieval');
const opening = { ...base.slots.opening, headerDepth: 3.8 };
const canopy = { ...base.slots.canopy, projection: 6.5 + 4 * Number.EPSILON };
const narrow = { ...base, arch: 'arcade', slots: { ...base.slots, opening, canopy } };
assert.throws(() => new TrimProfileRegistry([narrow]), /canopy bracket/);
