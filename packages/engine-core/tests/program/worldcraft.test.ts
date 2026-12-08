import assert from 'node:assert/strict';

import { voxelAt } from '../../src/compiler/structure/gridQuery';
import { structureFrameOffset } from '../../src/compiler/structure/meta/frame';
import { placementLocalOffset } from '../../src/compiler/world/footprint';
import { distToPolyline2d } from '../../src/compiler/world/landUse';
import { missingDoorSteps } from '../../src/compiler/world/village/facade';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { WORLD_ROAD_SURFACES } from '../../src/project/world/contract';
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
  assert.ok(tree.asset.startsWith('grand_'), 'an old tree shades the green');
  for (const kind of ['herb_pots', 'laundry', 'wheelbarrow', 'hitching_rail', 'bush', 'hedge']) {
    assert.ok(ofKind(kind).length > 0, `thornhold has ${kind}`);
  }
  const inn = placementOf('hold_inn');
  const rail = ofKind('hitching_rail').find((p) => p.id.includes(`_${inn.alias}_`));
  assert.ok(rail, 'riders can tie up at the inn');
};

/** A kerb laid in the street's own stone is invisible. */
const testKerbsContrastWithStreets = (): void => {
  const hf = world.heightfield;
  const surfaceAt = (x: number, z: number): string =>
    WORLD_ROAD_SURFACES[hf.roadSurface[worldGridIndex(hf, x, z)]!]!;
  const [cx, cz] = village.plazaCenter;
  const square = new Set<string>();
  for (let x = -5; x <= 5; x += 1)
    for (let z = -5; z <= 5; z += 1) square.add(surfaceAt(cx + x, cz + z));
  assert.ok(square.has('stone') && square.has('cobble'), 'the square is laid in two stones');
  const avenue = village.lanes.find((l) => l.rank === 'avenue' && !l.targetAlias)!;
  const others = [...village.lanes.filter((l) => l !== avenue), ...world.roads];
  let [kerbs, plain] = [0, 0];
  for (const [x, , z] of avenue.points) {
    for (let dx = -6; dx <= 6; dx += 1) {
      for (let dz = -6; dz <= 6; dz += 1) {
        const off = distToPolyline2d(x + dx, z + dz, avenue.points) - avenue.width * 0.5;
        const mask = hf.roadMask[worldGridIndex(hf, x + dx, z + dz)]!;
        if (off < 0.2 || off > 1 || mask < 0.7 || mask > 0.8) continue;
        if (others.some((l) => distToPolyline2d(x + dx, z + dz, l.points) < l.width * 0.5 + 2))
          continue;
        if (surfaceAt(x + dx, z + dz) === surfaceAt(x, z)) plain += 1;
        else kerbs += 1;
      }
    }
  }
  assert.ok(kerbs > 10, `the avenue has a kerb (${kerbs} cells)`);
  assert.ok(plain <= kerbs * 0.1, `${plain} kerb cells vanish into the avenue`);
};

testTradeSignsHangFromRealWalls();
testRaisedDoorsHaveSteps();
testSquareIsFurnished();
testKerbsContrastWithStreets();
console.log('worldcraft tests ok');
