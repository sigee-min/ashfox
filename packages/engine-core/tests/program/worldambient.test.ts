import assert from 'node:assert/strict';

import { voxelAt } from '../../src/compiler/structure/gridQuery';
import { structureFrameOffset } from '../../src/compiler/structure/meta/frame';
import type { WorldProduct } from '../../src/compiler/world';
import { findBridgeDeckAt } from '../../src/compiler/world/bridgeDeck';
import {
  distToPlacementBox,
  isPointInPlacement,
  placementLocalOffset,
} from '../../src/compiler/world/footprint';
import {
  WORLD_LIFE_STAGES,
  type WorldLifeLoop,
  type WorldLifeState,
} from '../../src/compiler/world/village/lifeTypes';
import { isWorldPropAsset, propSpecOf } from '../../src/compiler/world/village/propCatalog';
import { parseWorldSource } from '../../src/project/world';
import { MAX_STEP_M, solidSurface } from '../support/ground';
import { compileShowcaseWorld } from '../support/showworld';
import { TOWN_SRC } from '../support/towns';
import { compileTestWorld } from '../support/world';

const lifeOf = (w: WorldProduct): WorldLifeState => {
  assert.ok(w.worldState.life, `${w.id} is alive`);
  return w.worldState.life;
};
const settlementOf = (w: WorldProduct, name: string) => w.settlements.find((s) => s.name === name)!;

/** Furniture with some height to it; people step through open gates and crops, and over kerbs. */
const obstaclesOf = (s: WorldProduct['settlements'][number]) => [
  ...s.placements,
  ...(s.village?.props ?? []).flatMap((p) => {
    if (!isWorldPropAsset(p.asset) || p.kind === 'gate' || p.kind === 'crop') return [];
    const { half, hangs, underfoot } = propSpecOf(p.asset);
    return hangs || underfoot ? [] : [{ ...p, footprint: [half[0] * 2, half[1] * 2] as const }];
  }),
];

/** Walks a loop in short strides: never through a wall, a fence or a ledge. */
const assertLoopWalkable = (
  label: string,
  w: WorldProduct,
  obstacles: ReturnType<typeof obstaclesOf>,
  levelAt: ReturnType<typeof solidSurface>,
  loop: WorldLifeLoop,
): void => {
  assert.deepEqual(loop.points[0], loop.points[loop.points.length - 1], `${label} returns home`);
  assert.ok(loop.stops.length >= 2, `${label} goes somewhere`);
  for (const stop of loop.stops) {
    assert.ok(stop.dwellS > 0 && loop.points[stop.at], `${label} ${stop.activity}`);
  }
  for (let i = 1; i < loop.points.length; i += 1) {
    const [a, b] = [loop.points[i - 1]!, loop.points[i]!];
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) * 5));
    assert.ok(Math.abs(b[1] - a[1]) <= MAX_STEP_M, `${label} climbs ${a} > ${b}`);
    for (let k = 0; k <= steps; k += 1) {
      const t = k / steps;
      const [x, z] = [a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t];
      const hit = obstacles.find((o) => isPointInPlacement(o, x, z));
      assert.ok(!hit, `${label} walks through ${JSON.stringify(hit)}`);
      if (findBridgeDeckAt(w.bridges, x, z)) continue;
      const lift = Math.abs(levelAt(x, z) - (a[1] + (b[1] - a[1]) * t));
      assert.ok(lift <= MAX_STEP_M, `${label} is ${lift}m off the ground at ${x},${z}`);
    }
  }
};

const assertEveryoneWalks = (w: WorldProduct): void => {
  const levelAt = solidSurface(w);
  const life = lifeOf(w);
  const obstacles = new Map(w.settlements.map((s) => [s.name, obstaclesOf(s)]));
  for (const { id, settlement, loops } of [...life.residents, ...life.animals]) {
    for (const loop of loops) {
      const label = `${w.id} ${id} ${loop.stages.join('/')}`;
      assertLoopWalkable(label, w, obstacles.get(settlement)!, levelAt, loop);
    }
  }
};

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
  const { smoke } = lifeOf(w);
  let chimneys = 0;
  for (const e of smoke.filter((x) => x.building)) {
    const p = settlementOf(w, e.settlement).placements.find((q) => q.alias === e.building)!;
    assert.equal(e.kind, p.role === 'forge' ? 'forge' : 'hearth');
    const { grid } = w.structures![p.structure]!;
    const [ox, oy, oz] = structureFrameOffset(grid!);
    const [lx, lz] = placementLocalOffset(p, e.position[0], e.position[2]);
    const [x, z] = [Math.floor(lx - ox - 0.01), Math.floor(lz - oz - 0.01)];
    const mouth = Math.floor(e.position[1] - p.position[1] - oy);
    // A campfire's smoke starts inside the fire's own block.
    for (let y = grid!.chimneyTops ? mouth : mouth + 1; y < grid!.size[1]; y += 1) {
      assert.ok(voxelAt(grid!, x, y, z) < 1, `${e.id} rises freely`);
    }
    if (!grid!.chimneyTops) continue;
    chimneys += 1;
    const isStack = [mouth - 1, mouth - 2].some((y) => voxelAt(grid!, x, y, z) > 0);
    assert.ok(isStack, `${e.id} leaves a chimney`);
    assert.ok(e.levels.dawn > e.levels.noon && e.levels.night > e.levels.noon);
  }
  assert.ok(chimneys >= 8, `${chimneys} chimneys smoke`);
  for (const structure of ['artisan_shop', 'slate_row_house']) {
    const placements = settlementOf(w, 'thornhold').placements.filter(
      (placement) => placement.structure === structure,
    );
    assert.ok(placements.length > 0, `Thornhold places ${structure}`);
    for (const placement of placements) {
      assert.ok(
        smoke.some((e) => e.settlement === 'thornhold' && e.building === placement.alias),
        `${placement.alias} vents its hearth through its chimney`,
      );
    }
  }
  const cold = settlementOf(w, 'thornhold').placements.filter(
    (p) => !smoke.some((e) => e.building === p.alias),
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
  const { soundZones } = lifeOf(w);
  const cues = (kind: string): readonly string[] =>
    soundZones
      .filter((z) => z.settlement === 'thornhold' && z.kind === kind)
      .flatMap((z) => z.layers.map((l) => l.cue));
  assert.deepEqual(cues('forge'), ['anvil_strike', 'forge_crackle']);
  assert.deepEqual(cues('tavern'), ['tavern_murmur', 'hearth_crackle']);
  assert.ok(cues('plaza').includes('well_bucket'));
  assert.ok(cues('farmyard').includes('chicken_cluck'));
  assert.equal(new Set(soundZones.map((z) => z.id)).size, soundZones.length);
  for (const z of soundZones) {
    assert.ok(z.innerRadius < z.radius, z.id);
    for (const { cue, gain, levels, everyS } of z.layers) {
      assert.ok(gain > 0 && gain <= 1, `${z.id} ${cue}`);
      assert.ok(WORLD_LIFE_STAGES.every((s) => levels[s] >= 0 && levels[s] <= 1));
      assert.ok(!everyS || everyS[0] < everyS[1]);
      if (cue === 'birdsong') assert.ok(levels.night === 0 && levels.dawn === 1);
      if (cue === 'crickets') assert.ok(levels.night === 1 && levels.noon === 0);
    }
  }
};

const thornhold = compileShowcaseWorld('thornhold_basin');
testResidentsKeepRealHours(thornhold);
testAnimalsStayHome(thornhold);
testSmokeLeavesRealChimneys(thornhold);
testEveryPlaceSoundsLikeItself(thornhold);
for (const id of ['thornhold_basin', 'aethelgard_openworld', 'frostspire_basin']) {
  assertEveryoneWalks(id === thornhold.id ? thornhold : compileShowcaseWorld(id));
}

const roughTown = (): WorldProduct =>
  compileTestWorld(
    parseWorldSource(TOWN_SRC.replace(/seed = \d+/, 'seed = 259'), 'rough_town.ashfox'),
    {},
    { tavern: 'inn', thatch_cottage: 'dwelling' },
  );
const rough = roughTown();
assertEveryoneWalks(rough);
assert.ok(lifeOf(rough).residents.length >= 5, 'rough ground still has neighbours');
assert.deepEqual(lifeOf(rough).smoke, [], 'a footprint without a compiled fire has no smoke');
assert.deepEqual(
  roughTown().worldState.life,
  rough.worldState.life,
  'the same world lives the same',
);

const wild = parseWorldSource(
  'ashfox 1\nworld wild { terrain { size = 128u; chunk_size = 64u; seed = 9; } }',
  'wild.ashfox',
);
assert.equal(compileTestWorld(wild).worldState.life, undefined);
console.log('worldambient tests ok');
