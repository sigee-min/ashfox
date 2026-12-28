import assert from 'node:assert/strict';

import {
  shapeBoxSpecs,
  doorHingeCorner,
  isRecessedOpeningShape,
  openingRecessDepth,
} from '../../src/compiler/structure/mesh/subvoxel';
import { describeBlockState } from '../../src/compiler/structure/tiles';
import { registerTest } from '../support/pending';
import { showcaseEntryNames, sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import { assertShowcaseStructureLods } from '../support/structurelod';

const assertRecessedDoorAndWindowLodContracts = (): void => {
  const name = showcaseEntryNames('structures')[0]!;
  const product = sliceShowcaseWorkspaceCached({ structures: [name] }).products.find(
    (p) => p.kind === 'structure' && p.entry.entryName === name,
  )!;
  assert.equal(product.kind, 'structure');
  const doorState = product.structure.grid.states.find((s) => s.descriptor.shape === 'door');
  assert.ok(doorState, 'showcase structure exposes a door state');
  const doorBase = {
    ...describeBlockState(doorState),
    doorParts: doorState.descriptor.doorParts ?? {
      panel: 'oak_planks',
      window: 'glass',
      handle: 'gold_block',
      trim: 'dark_oak_planks',
    },
  };
  assert.equal(isRecessedOpeningShape('door'), true);
  assert.equal(isRecessedOpeningShape('pane'), true);
  assert.equal(isRecessedOpeningShape('full'), false);
  const doorOp = {
    room: 'r0',
    kind: 'door' as const,
    wall: 'south' as const,
    from: [0, 0, 0] as const,
    to: [0, 1, 0] as const,
  };
  const recess = openingRecessDepth(doorOp, 5.5);
  assert.ok(recess > 0 && recess <= 4, `door recess ${recess} fits reveal band`);
  assert.equal(openingRecessDepth({ ...doorOp, kind: 'window' }, 5.5), 5.5);
  const cases = [
    ['north', 'left', 'lower', false],
    ['east', 'right', 'lower', false],
    ['south', 'left', 'upper', false],
    ['west', 'left', 'lower', false],
    ['west', 'right', 'upper', true],
    ['north', 'left', 'lower', true],
    ['south', 'right', 'lower', true],
  ] as const;
  for (const [facing, hinge, half, open] of cases) {
    const state = { name: 'oak_door', properties: { hinge, half } };
    const desc = { ...doorBase, doorOpen: open };
    const boxes = shapeBoxSpecs(desc, state, facing, false, 'oak_planks');
    assert.ok(boxes.length >= 4, `${facing}/${hinge}/${half}/${open} emits multi-part door`);
    const corner = doorHingeCorner(facing, hinge);
    if (!open) {
      const isZ = facing === 'north' || facing === 'south';
      const axis = isZ ? 2 : 0;
      const hiSide = facing === 'north' || facing === 'west';
      for (const b of boxes) {
        if (b.tileOverride === doorBase.doorParts.handle) continue;
        const gap = hiSide ? 16 - b.to[axis] : b.from[axis];
        assert.ok(gap >= recess - 1e-6, `${facing}/${hinge}/${half} leaf overlaps reveal (${gap})`);
      }
      assert.equal(corner[axis], hiSide ? 16 - recess : recess);
    }
    if (half === 'upper') {
      assert.ok(
        boxes.some((b) => b.layer === 'cutout' && b.tileOverride === doorBase.doorParts.window),
        'upper door keeps window cutout',
      );
    }
  }
};

registerTest(
  assertShowcaseStructureLods(false).then(() => {
    assertRecessedDoorAndWindowLodContracts();
  }),
);
