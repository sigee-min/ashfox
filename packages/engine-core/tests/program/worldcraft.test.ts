import assert from 'node:assert/strict';

import { voxelAt } from '../../src/compiler/structure/gridQuery';
import { structureFrameOffset } from '../../src/compiler/structure/meta/frame';
import { placementLocalOffset } from '../../src/compiler/world/footprint';
import { missingDoorSteps } from '../../src/compiler/world/village/facade';
import { compileShowcaseWorld } from '../support/showworld';

const world = compileShowcaseWorld('thornhold_basin');
const thornhold = world.settlements.find((s) => s.name === 'thornhold')!;
const village = thornhold.village!;
const ofKind = (kind: string) => village.props.filter((p) => p.kind === kind);
const placementOf = (alias: string) => thornhold.placements.find((p) => p.alias === alias)!;
const refOf = (structure: string) => world.structures![structure]!;

const testTradeSignsHangFromRealWalls = (): void => {
  const trades = { inn: 'sign_tavern', forge: 'sign_forge', shop: 'sign_shop' } as const;
  for (const [role, asset] of Object.entries(trades)) {
    const building = thornhold.placements.find((p) => p.role === role)!;
    const sign = village.props.find((p) => p.id === `shop_sign_${building.alias}`);
    assert.equal(sign?.asset, asset, `${role} shows its trade`);
    assert.equal(sign!.facingDeg, building.facingDeg, `${role} sign faces the street`);
    const grid = refOf(building.structure).grid!;
    const [ox, , oz] = structureFrameOffset(grid);
    const [lx, lz] = placementLocalOffset(building, sign!.position[0], sign!.position[2]);
    const [x, front] = [Math.floor(lx - ox), Math.round(lz - 0.5 - oz)];
    assert.ok(voxelAt(grid, x, 3, front - 1) > 0, `${role} sign bracket is let into a wall`);
    assert.ok(voxelAt(grid, x, 3, front) < 1, `${role} sign hangs in the open`);
  }
};

const testRaisedDoorsHaveSteps = (): void => {
  const treads = (world.civilBlocks ?? []).filter(
    (b) => b.kind === 'staircase' && b.shape === 'stair',
  );
  let raised = 0;
  for (const p of thornhold.placements) {
    const cells = missingDoorSteps(refOf(p.structure));
    const steps = treads.filter((b) => b.ownerId === `thornhold.${p.alias}`);
    assert.equal(steps.length, cells.length, `${p.alias} climbs to every raised sill`);
    for (const b of steps) {
      assert.equal(b.y, p.padElevation, `${p.alias} step stands on its pad`);
      const [lx, lz] = placementLocalOffset(p, b.x + 0.5, b.z + 0.5);
      assert.ok(cells.some(([x, z]) => Math.hypot(x - lx, z - lz) < 0.01));
      const climb = { 0: [0, -1], 90: [1, 0], 180: [0, 1], 270: [-1, 0] }[b.facing];
      const [ahead] = [placementLocalOffset(p, b.x + 0.5 + climb[0]!, b.z + 0.5 + climb[1]!)];
      assert.ok(ahead[1] < lz, `${p.alias} step climbs toward the door`);
    }
    raised += cells.length;
  }
  assert.ok(raised >= 5, 'the modular houses have raised sills');
};

const testSquareIsFurnished = (): void => {
  const stalls = ofKind('market_stall').map((p) => p.asset);
  assert.ok(stalls.length >= 3 && new Set(stalls).size === stalls.length, 'no two stalls alike');
  assert.equal(ofKind('notice_board').length, 1);
  const tree = village.props.find((p) => p.id === 'tree_plaza')!;
  assert.ok(['orchard_tree', 'blossom_maple'].includes(tree.asset), 'an old tree shades the green');
  for (const kind of ['herb_pots', 'laundry', 'wheelbarrow', 'hitching_rail', 'bush', 'hedge']) {
    assert.ok(ofKind(kind).length > 0, `thornhold has ${kind}`);
  }
  const inn = placementOf('hold_inn');
  const rail = ofKind('hitching_rail').find((p) => p.id.includes(`_${inn.alias}_`));
  assert.ok(rail, 'riders can tie up at the inn');
};

testTradeSignsHangFromRealWalls();
testRaisedDoorsHaveSteps();
testSquareIsFurnished();
console.log('worldcraft tests ok');
