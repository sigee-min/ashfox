import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import type { StructureGrid, StructureOpeningMeta } from '../../src/compiler/structure/contract';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { emitWindowAndDoorTrims } from '../../src/compiler/structure/trim/trimOpenings';
import {
  resolveTrimProfile,
  type TrimProfile,
} from '../../src/compiler/structure/trim/trimProfile';

const collect = (
  grid: StructureGrid,
  op: StructureOpeningMeta,
  profile: TrimProfile,
  maxY = grid.size[1],
) => {
  const boxes: { tile: string; start: number; end: number; height: number }[] = [];
  const axis = op.wall === 'north' ? 0 : 2;
  const count = emitWindowAndDoorTrims({
    ctx: {
      grid: { ...grid, openings: [op], interiors: [] },
      descriptors: grid.states.map(describeBlockState),
      parsedStates: grid.states.map(cacheBlockState),
      maxY,
    },
    profile,
    emitStrut: () => assert.fail('unexpected strut'),
    emitBox(pos, _sample, spec, tile) {
      const base = pos[axis] * 16;
      boxes.push({
        tile,
        start: base + spec.from[axis],
        end: base + spec.to[axis],
        height: spec.to[1] - spec.from[1],
      });
      return 1;
    },
  });
  assert.equal(count, boxes.length);
  return boxes;
};

const assertRouting = (
  grid: StructureGrid,
  op: StructureOpeningMeta,
  profile: TrimProfile,
  shutters: boolean,
) => {
  const { jambTile, archTile, headerStyle } = profile.slots.opening;
  const door = collect(grid, { ...op, kind: 'door' }, profile);
  const arch = collect(grid, { ...op, kind: 'arch' }, profile);
  const arcade = collect(grid, { ...op, kind: 'arcade' }, profile);
  const bay = collect(grid, { ...op, kind: 'bay_window' }, profile);
  const window = collect(grid, op, profile);
  assert.equal(door.length, headerStyle === 'keystone_arch' ? 6 : 5);
  assert.equal(arch.length, door.length + 8);
  assert.deepEqual(arcade, arch);
  const jambs = door.slice(0, 2);
  assert.deepEqual(
    jambs.map((box) => box.tile),
    [jambTile, jambTile],
  );
  assert.deepEqual(
    arch.slice(0, 2),
    jambs.map((box) => ({ ...box, tile: archTile })),
  );
  assert.deepEqual(arch.slice(10), door.slice(2));
  assert.deepEqual(bay.slice(0, arch.length), [...jambs, ...arch.slice(2)]);
  assert.ok(bay.length > arch.length);
  assert.deepEqual(window.slice(0, bay.length), bay);
  assert.deepEqual(
    window.slice(bay.length).map((box) => box.height),
    shutters ? [31, 1.5, 1.5, 31, 1.5, 1.5] : [],
  );
};

export const assertOpeningTrim = (grid: StructureGrid, width: number): void => {
  const profile = resolveTrimProfile(testStructureCatalog.trim, 'gothic');
  for (const wall of ['north', 'east'] as const) {
    const op = grid.openings.find((o) => o.wall === wall && o.kind === 'window');
    assert.ok(op);
    const axis = wall === 'north' ? 0 : 2;
    assert.equal(op.to[axis] - op.from[axis] + 1, width);
    const midpoint = (op.from[axis] + op.to[axis] + 1) * 8;
    const keys = collect(grid, op, profile).filter((box) => box.height === 6.8);
    assert.deepEqual(keys, [
      {
        tile: profile.slots.opening.keystoneTile,
        start: midpoint - 2,
        end: midpoint + 2,
        height: 6.8,
      },
    ]);
    const clipped = collect(grid, op, profile, op.to[1] + 1);
    assert.ok(!clipped.some((box) => box.height === 6.8));
    if (width === 2) {
      assertRouting(grid, op, resolveTrimProfile(testStructureCatalog.trim, 'medieval'), true);
      assertRouting(grid, op, profile, false);
    }
  }
};
