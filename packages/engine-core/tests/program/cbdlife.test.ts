import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  createWorldLifeController,
  worldModelBindings,
} from '../../../library/sdk/three/adapters/v185';
import { WORLD_TIME_STAGES } from '../../../library/sdk/spec/timeStages';
import type { WorldLifeState } from '../../src/compiler/world/village/lifeTypes';
import { boulevardProbe } from '../support/highrise';
import { compileWithStdLook } from '../support/look';
import { transitGrid } from '../support/district';
import { drawCallsOf, realNpcKit } from '../support/npckit';
import { registerTest } from '../support/pending';

const { unit, options } = boulevardProbe();
const compile = () =>
  compileWithStdLook(
    { ...unit, boulevards: [{ ...unit.boulevards[0]!, crossings: [120, 280, 520] }] },
    options,
  );
const world = compile();
const section = world.boulevards[0]!;
const life = world.worldState.life!;
const again = compile().worldState.life!;
assert.deepEqual(again.residents, life.residents);
assert.deepEqual(again.vehicles, life.vehicles);
assert.equal(section.length, 640);
assert.equal(life.residents.length, 64);
assert.equal(new Set(life.residents.map((r) => r.id)).size, 64);
assert.deepEqual(life.residentModels, [
  'npc_commuter_casual',
  'npc_commuter_coat',
  'npc_commuter_suit',
]);

const inside = (polygon: readonly (readonly [number, number])[], x: number, z: number) =>
  polygon.every(([px, pz], i) => {
    const [qx, qz] = polygon[(i + 1) % polygon.length]!;
    return (qx - px) * (z - pz) - (qz - pz) * (x - px) >= -1e-5;
  });
const activities = new Set<string>();
let crossed = false;
for (const resident of life.residents) {
  assert.ok(world.settlements.some((s) => s.placements.some((p) => p.alias === resident.home)));
  const [loop] = resident.loops;
  assert.ok(loop);
  assert.deepEqual(loop.stages, WORLD_TIME_STAGES);
  assert.deepEqual(loop.points[0], loop.points.at(-1));
  for (const stop of loop.stops) {
    activities.add(stop.activity);
    const [x, , z] = loop.points[stop.at]!;
    const station = z - section.from[1];
    if (stop.activity === 'podium') {
      const podium = world.settlements
        .flatMap((s) => s.placements)
        .find((p) => p.alias === resident.home)!;
      assert.equal(z, podium.doorThreshold![1]);
    } else
      assert.ok(
        section.furnitureSlots.some(
          (f) => f.kind === stop.activity && f.station === station && x * f.position[0] > 0,
        ),
      );
  }
  for (let i = 1; i < loop.points.length; i++) {
    const [x, , z] = loop.points[i - 1]!,
      [u, , v] = loop.points[i]!;
    const steps = Math.ceil(Math.hypot(x - u, z - v) * 2);
    assert.ok(steps > 0);
    for (let j = 0; j <= steps; j++) {
      const px = x + ((u - x) * j) / steps,
        pz = z + ((v - z) * j) / steps;
      if (section.crossings.some((c) => inside(c.zebraPolygon, px, pz))) {
        crossed = true;
        continue;
      }
      assert.ok(
        section.sidewalks.some(
          (s) => inside(s.walkBand, px, pz) || inside(s.furnitureBand, px, pz),
        ),
      );
    }
  }
}
assert.ok(crossed);
assert.deepEqual(activities, new Set(['bus_stop', 'subway_exit', 'podium']));

const lanes = section.carriageways;
const vehicles = life.vehicles!;
assert.equal(new Set(vehicles.map((v) => v.id)).size, vehicles.length);
for (const lane of lanes) {
  const tracks = vehicles.filter((v) => inside(lane.polygon, v.points[0]![0], v.points[0]![2]));
  assert.ok(tracks.length >= 2);
  for (const track of tracks) {
    for (const [i, [x, , z]] of track.points.entries()) {
      assert.ok(inside(lane.polygon, x, z));
      if (i) assert.ok((z - track.points[i - 1]![2]) * lane.direction > 0);
    }
    assert.deepEqual(
      new Set(track.holds!.map((h) => track.points[h.at]![2] - section.from[1])),
      new Set(section.crossings.map((c) => c.stopBars.find((b) => b.side === lane.side)!.station)),
    );
  }
}

const runtime = async (meta: WorldLifeState) =>
  createWorldLifeController(new THREE.Group(), meta, {
    npcs: await realNpcKit(worldModelBindings(meta)),
  });
type Controller = Awaited<ReturnType<typeof runtime>>;
const checkTraffic = (controller: Controller) => {
  const matrix = new THREE.Matrix4();
  const prev = new Map<string, number>();
  const held = new Set<string>();
  const fleets: THREE.InstancedMesh[] = [];
  controller.group.traverse((o) => {
    if (o instanceof THREE.InstancedMesh && o.name.startsWith('ashfoxWorldVehicles_'))
      fleets.push(o);
  });
  assert.equal(fleets.length, 3);
  assert.equal(
    fleets.reduce((n, f) => n + f.count, 0),
    vehicles.length,
  );
  for (let frame = 0; frame < 600; frame++) {
    controller.update(0.25, 'noon');
    const stations = lanes.map(() => [] as number[]);
    for (const fleet of fleets)
      for (let i = 0; i < fleet.count; i++) {
        fleet.getMatrixAt(i, matrix);
        const e = matrix.elements;
        if (Math.abs(e[10]!) < 1e-5) continue;
        const x = e[12]!,
          z = e[14]!;
        const lane = lanes.find((l) => inside(l.polygon, x, z))!;
        assert.equal(-Math.sign(e[10]!), lane.direction);
        const id = fleet.name + i;
        if (prev.get(id) === z) {
          assert.ok(
            section.crossings.some((c) =>
              c.stopBars.some(
                (b) => b.side === lane.side && Math.abs(section.from[1] + b.station - z) < 1e-4,
              ),
            ),
          );
          held.add(lane.index + '/' + z);
        }
        prev.set(id, z);
        const sameLane = stations[lane.index]!;
        assert.ok(sameLane.every((s) => Math.abs(z - s) >= 6));
        sameLane.push(z);
      }
  }
  assert.equal(held.size, lanes.length * section.crossings.length);
};

const budget = (controller: Controller) => {
  const tick = () => controller.update(1 / 60, 'noon');
  for (let i = 0; i < 180; i++) tick();
  const calls = drawCallsOf(controller.group.getObjectByName('ashfoxWorldLife_npcs')!);
  assert.ok(calls > 0 && calls <= 12);
  const samples = Array.from({ length: 5 }, () => {
    const start = performance.now();
    for (let i = 0; i < 500; i++) tick();
    return (performance.now() - start) / 500;
  });
  const ms = samples.sort((a, b) => a - b)[2]!;
  assert.ok(ms <= 0.2, `life update ${ms} ms/frame`);
  return { calls, ms };
};

registerTest(
  (async () => {
    const metro = await runtime(transitGrid().worldState.life!);
    const baseline = budget(metro);
    metro.dispose();
    const cbd = await runtime(life);
    for (const stage of WORLD_TIME_STAGES) {
      for (let i = 0; i < 4; i++) cbd.update(0.5, stage);
      assert.ok(cbd.agents.filter((a) => a.present).length >= 48);
    }
    checkTraffic(cbd);
    const measured = budget(cbd);
    assert.ok(measured.calls <= baseline.calls);
    console.log('Headless life frame medians (ms) and crowd draws', {
      transit: baseline,
      cbd: measured,
    });
    cbd.dispose();
  })(),
);
