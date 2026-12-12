import assert from 'node:assert/strict';

import { voxelAt } from '../../src/compiler/structure/gridQuery';
import { structureFrameOffset } from '../../src/compiler/structure/meta/frame';
import type { WorldProduct } from '../../src/compiler/world';
import {
  distToPlacementBox,
  isPointInPlacement,
  placementLocalOffset,
} from '../../src/compiler/world/footprint';
import type { WorldLifeState } from '../../src/compiler/world/village/lifeTypes';
import { parseWorldSource } from '../../src/project/world';
import { assertEveryoneWalks } from '../support/lifewalk';
import { compileShowcaseWorld } from '../support/showworld';
import { TOWN_SRC } from '../support/towns';
import { compileTestWorld } from '../support/world';

const lifeOf = (w: WorldProduct): WorldLifeState => {
  assert.ok(w.worldState.life, `${w.id} is alive`);
  return w.worldState.life;
};
const settlementOf = (w: WorldProduct, name: string) => w.settlements.find((s) => s.name === name)!;

const NEAR_PROP: Readonly<Record<string, readonly string[]>> = {
  sit: ['bench'],
  browse: ['market_stall'],
  draw_water: ['well', 'fountain'],
  read_notices: ['notice_board'],
  smith: ['anvil'],
};

const testResidentsKeepRealHours = (w: WorldProduct): void => {
  const { residents } = lifeOf(w);
  for (const r of residents) {
    const s = settlementOf(w, r.settlement);
    const home = s.placements.find((p) => p.alias === r.home)!;
    for (const loop of r.loops) {
      const [x, , z] = loop.points[0]!;
      const [dx, dz] = home.doorThreshold!;
      assert.ok(Math.hypot(x - dx, z - dz) < 1, `${r.id} starts at their own door`);
      for (const stop of loop.stops) {
        const kinds = NEAR_PROP[stop.activity];
        if (!kinds) continue;
        const [px, , pz] = loop.points[stop.at]!;
        const near = s.village!.props.some(
          (p) =>
            kinds.includes(p.kind) && Math.hypot(p.position[0] - px, p.position[2] - pz) <= 3.2,
        );
        assert.ok(near, `${r.id} can ${stop.activity} at ${px},${pz}`);
      }
    }
    const isOutAtNight = r.loops.some((l) => l.stages.includes('night'));
    assert.equal(isOutAtNight, r.trade === 'guard', `${r.id} after dark`);
  }
  const trades = new Set(residents.map((r) => r.trade));
  for (const trade of ['villager', 'farmer', 'smith', 'shopkeeper', 'innkeeper', 'guard'] as const)
    assert.ok(trades.has(trade), `thornhold has a ${trade}`);
};

const testAnimalsStayHome = (w: WorldProduct): void => {
  const { animals } = lifeOf(w);
  assert.ok(animals.some((a) => a.species === 'chicken'));
  assert.ok(animals.some((a) => a.species !== 'chicken'));
  for (const a of animals) {
    const s = settlementOf(w, a.settlement);
    const house = s.placements.find((p) => p.alias === a.yard);
    const plot = s.village!.farmPlots?.find((f) => f.id === a.yard);
    for (const [x, , z] of a.loops[0]!.points) {
      if (house) assert.ok(distToPlacementBox(house, x, z) <= 7.1, `${a.id} strays`);
      else {
        const field = { ...plot!, position: [plot!.center[0], 0, plot!.center[1]] as const };
        assert.ok(isPointInPlacement({ ...field, footprint: plot!.size }, x, z), `${a.id} strays`);
      }
    }
  }
};

const testSmokeLeavesRealChimneys = (w: WorldProduct): void => {
  const smoke = lifeOf(w).ambientEmitters.filter((e) => e.preset === 'chimney_smoke');
  let chimneys = 0;
  for (const e of smoke) {
    assert.equal(e.shape, 'point');
    assert.ok(e.position, 'chimney_smoke emitter has point position');
    const owner = settlementOf(w, 'thornhold').placements.find((q) => {
      const [lx, lz] = placementLocalOffset(q, e.position![0], e.position![2]);
      return Math.abs(lx) <= q.footprint[0] * 0.5 + 1 && Math.abs(lz) <= q.footprint[1] * 0.5 + 1;
    });
    if (!owner) continue;
    assert.equal(e.rateScale > 1.05, owner.role === 'forge');
    const { grid } = w.structures![owner.structure]!;
    const [ox, oy, oz] = structureFrameOffset(grid!);
    const [lx, lz] = placementLocalOffset(owner, e.position![0], e.position![2]);
    const [x, z] = [Math.floor(lx - ox - 0.01), Math.floor(lz - oz - 0.01)];
    const mouth = Math.floor(e.position![1] - owner.position[1] - oy);
    for (let y = grid!.chimneyTops ? mouth : mouth + 1; y < grid!.size[1]; y += 1) {
      assert.ok(voxelAt(grid!, x, y, z) < 1, `${owner.alias} chimney rises freely`);
    }
    if (!grid!.chimneyTops) continue;
    chimneys += 1;
    const isStack = [mouth - 1, mouth - 2].some((y) => voxelAt(grid!, x, y, z) > 0);
    assert.ok(isStack, `${owner.alias} smoke leaves a chimney`);
    assert.equal(e.stageMask, 15);
  }
  assert.ok(chimneys >= 8, `${chimneys} chimneys smoke`);
  for (const structure of ['artisan_shop', 'slate_row_house']) {
    const placements = settlementOf(w, 'thornhold').placements.filter(
      (placement) => placement.structure === structure,
    );
    assert.ok(placements.length > 0, `Thornhold places ${structure}`);
    for (const placement of placements) {
      assert.ok(
        smoke.some((e) => e.lightRef?.startsWith(`thornhold/${placement.alias}/`)),
        `${placement.alias} vents its hearth through its chimney`,
      );
    }
  }
  const cold = settlementOf(w, 'thornhold').placements.filter(
    (p) => !smoke.some((e) => e.lightRef?.startsWith(`thornhold/${p.alias}/`)),
  );
  const lit = new Set(
    (w.worldState.interiorLights ?? [])
      .filter((l) => l.flicker === 0.1)
      .map((l) => l.id.split('/')[1]),
  );
  for (const p of cold) {
    const hasChimney = Boolean(w.structures![p.structure]!.grid!.chimneyTops);
    assert.ok(!hasChimney || !lit.has(p.alias), `${p.alias} has a fire and a chimney but no smoke`);
  }
};

const testEveryPlaceSoundsLikeItself = (w: WorldProduct): void => {
  const { emitters, enclosures, beds, presets } = w.ambience;
  const presetsUsed = new Set([...emitters.map((e) => e.preset), ...beds.map((b) => b.preset)]);
  assert.ok(presetsUsed.has('forge'), 'thornhold forge emits forge');
  assert.ok(presetsUsed.has('tavern_murmur'), 'thornhold tavern emits tavern_murmur');
  assert.ok(presetsUsed.has('hearth_fire'), 'thornhold hearths emit hearth_fire');
  assert.ok(presetsUsed.has('plaza_crowd'), 'thornhold settlement emits plaza_crowd');
  assert.ok(presetsUsed.has('farmyard'), 'thornhold farmyard emits farmyard');
  assert.ok(enclosures.length > 0, 'thornhold emits indoor room enclosures');
  assert.ok(beds.length > 0, 'thornhold emits carved outdoor beds');
  for (const id of presetsUsed) {
    const def = presets[id];
    assert.ok(def, `preset ${id} declared in manifest ambience.presets`);
    assert.ok(def.layers.length > 0, `preset ${id} has sound layers`);
    for (const layer of def.layers) {
      assert.ok(layer.gain > 0 && layer.gain <= 1, `${id} ${layer.sound} gain`);
      assert.ok(!layer.intervalS || layer.intervalS[0] < layer.intervalS[1]);
    }
  }
  const seeds = emitters.map((e) => e.seed);
  assert.equal(new Set(seeds).size, seeds.length, 'emitter seeds are unique');
};

const thornhold = compileShowcaseWorld('thornhold_basin');
testResidentsKeepRealHours(thornhold);
testAnimalsStayHome(thornhold);
testSmokeLeavesRealChimneys(thornhold);
testEveryPlaceSoundsLikeItself(thornhold);
for (const id of ['thornhold_basin', 'aethelgard_openworld', 'frostspire_basin']) {
  const w = id === thornhold.id ? thornhold : compileShowcaseWorld(id);
  assertEveryoneWalks(w, lifeOf(w));
}

const roughTown = (): WorldProduct =>
  compileTestWorld(
    parseWorldSource(TOWN_SRC.replace(/seed = \d+/, 'seed = 259'), 'rough_town.ashfox'),
    {},
    { tavern: 'inn', thatch_cottage: 'dwelling' },
  );
const rough = roughTown();
assertEveryoneWalks(rough, lifeOf(rough));
assert.ok(lifeOf(rough).residents.length >= 5, 'rough ground still has neighbours');
assert.deepEqual(
  lifeOf(rough).ambientEmitters.filter((e) => e.preset === 'chimney_smoke'),
  [],
  'a footprint without a compiled fire has no smoke',
);
assert.deepEqual(
  roughTown().worldState.life,
  rough.worldState.life,
  'the same world lives the same',
);

const wild = parseWorldSource(
  'ashfox 1\nworld wild { terrain { size = 128u; chunk_size = 64u; seed = 9; } }',
  'wild.ashfox',
);
const wildProduct = compileTestWorld(wild);
const wildLife = lifeOf(wildProduct);
assert.deepEqual(wildLife.residents, [], 'no settlement residents in the wilderness');
assert.deepEqual(wildLife.archetypes, []);
assert.deepEqual(wildLife.animals, []);
assert.deepEqual(wildLife.flocks, []);
assert.deepEqual(wildProduct.ambience.enclosures, [], 'wilderness has no indoor enclosures');
assert.ok(wildProduct.ambience.beds.length > 0, 'wilderness still emits outdoor ambience beds');
assert.ok(
  wildProduct.worldState.weatherPresets.some(
    (p) => p.precipKind === 'rain' && p.precipIntensity > 0,
  ),
  'world weather exists without settlements',
);
assert.ok(
  wildLife.ambientPresets?.rain && wildLife.ambientPresets?.splash,
  'world weather presets project without settlements',
);
assert.equal(
  wildLife.ambientEmitters.some((e) => e.preset === 'rain' || e.preset === 'snow'),
  false,
  'camera-local weather emits no world-space precipitation box emitter',
);
assert.ok(
  wildLife.ambientEmitters.every((e) => e.shape !== 'point'),
  'no settlement point effects',
);
console.log('worldambient tests ok');
