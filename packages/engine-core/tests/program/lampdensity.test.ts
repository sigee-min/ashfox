import assert from 'node:assert/strict';
import type {
  WorldCompiledLane,
  WorldCompiledSettlement,
  WorldProduct,
  WorldVillageProp,
} from '../../src/compiler/world/contract';
import { createDressingClearance } from '../../src/compiler/world/village/clearance';
import { crowdsFixture } from '../../src/compiler/world/village/fixtureSpacing';
import {
  curbPoses,
  STREET_CROWN_M,
  streetTreeSpots,
} from '../../src/compiler/world/village/modernLane';
import { blockCentre } from '../../src/compiler/world/village/propSite';
import { propSpecOf } from '../../src/compiler/world/village/propCatalog';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';

const village = (name: string, at: string, dressing: string) => `
  settlement ${name} {
    at = ${at};
    radius = 40;
    safe_zone = 44;
    plan = main_street;
    tier = town;
    palette = timber_stone;
    center = well;
    dressing = ${dressing};
    buildings {
      tavern as inn;
      blacksmith as smith;
      timber_house as hall;
      thatch_cottage as hut;
    }
  }`;

const MEDIEVAL_SRC = `ashfox 1
world lamp_density_probe {
${VILLAGE_TREE_IMPORTS}
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/blacksmith.ashfox" as blacksmith;
  import "../structures/timber_house.ashfox" as timber_house;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  terrain { size = 384u; chunk_size = 96u; seed = 31; sea_level = 0; hydrology { rivers = 0; lakes = false; } }
  region vale { landform = continent; at = (0, 0); radius = 190; elevation = 16; climate = temperate; blend = 20; }
  ${village('low_town', '(-110, 0)', 'low')}
  ${village('mid_town', '(0, 0)', 'medium')}
  ${village('high_town', '(110, 0)', 'high')}
}`;

const MODERN_SRC = `ashfox 1
world urban_lamp_probe {
${VILLAGE_TREE_IMPORTS}
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 384u; chunk_size = 96u; sea_level = 0; seed = 88; hydrology { rivers = 0; lakes = false; } }
  region plain { landform = continent; at = (0, 0); radius = 180; elevation = 48; climate = temperate; blend = 28; }
  settlement downtown {
    at = (0, 0);
    radius = 64;
    tier = metropolis;
    plan = grid;
    palette = concrete_glass;
    fortified = false;
    dressing = high;
    buildings {
      timber_house as metro_hall;
      timber_house as arcade_a;
      timber_house as office_c;
      timber_house as shop_d;
    }
  }
}`;

/** The fixture-spacing table's lamp-to-lamp minimum (#542). */
const LAMP_TO_LAMP_M = 4.5;

const settlementOf = (prod: WorldProduct, name: string): WorldCompiledSettlement =>
  prod.settlements.find((s) => s.name === name)!;

const propsOf = (s: WorldCompiledSettlement, prefix: string): readonly WorldVillageProp[] =>
  (s.village?.props ?? []).filter((p) => p.id.startsWith(prefix));

const xzDist = (a: readonly number[], b: readonly number[]): number =>
  Math.hypot(a[0]! - b[0]!, a[2]! - b[2]!);

/** Distance along and signed offset across a lane polyline, of a point. */
const projectOnLane = (lane: WorldCompiledLane, p: readonly number[]) => {
  let best = { along: 0, across: 0, gap: Infinity };
  let acc = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
    const len = Math.hypot(vx, vz);
    if (len < 1e-4) continue;
    const t = Math.max(0, Math.min(1, ((p[0]! - a[0]) * vx + (p[2]! - a[2]) * vz) / (len * len)));
    const across = ((p[2]! - a[2]) * vx - (p[0]! - a[0]) * vz) / len;
    const gap = Math.hypot(p[0]! - (a[0] + vx * t), p[2]! - (a[2] + vz * t));
    if (gap < best.gap) best = { along: acc + t * len, across, gap };
    acc += len;
  }
  return best;
};

const testMedievalPlazasAndStreets = (prod: WorldProduct): void => {
  const expected = { low_town: 4, mid_town: 6, high_town: 8 } as const;
  for (const [name, plaza] of Object.entries(expected)) {
    const s = settlementOf(prod, name);
    const plazaLamps = propsOf(s, 'lantern_plaza_');
    assert.equal(plazaLamps.length, plaza, `${name} rings its plaza with ${plaza} lamps`);
    assert.ok(plazaLamps.every((p) => p.asset === 'village_lantern' && p.emitsLight));
    const span = propsOf(s, 'lantern_span_');
    assert.ok(span.length > 0, `${name} lights its streets between junctions`);
    const streetLamps = (s.village?.props ?? []).filter((p) => p.asset === 'village_lantern');
    for (const lamp of span) {
      const nearest = Math.min(
        ...streetLamps.filter((o) => o !== lamp).map((o) => xzDist(o.position, lamp.position)),
      );
      assert.ok(nearest >= 5, `${name}:${lamp.id} keeps lamp spacing (${nearest.toFixed(1)} m)`);
    }
    const lit = s
      .village!.lanes.filter((l) => l.targetAlias === undefined)
      .flatMap((lane) =>
        lane.points.map((pt) => streetLamps.some((l) => xzDist(l.position, pt) < 14)),
      );
    const share = lit.filter(Boolean).length / Math.max(1, lit.length);
    assert.ok(
      share >= 0.8,
      `${name} streets stay within 14 m of a lamp (${(share * 100).toFixed(0)}%)`,
    );
    const lights = prod.worldState.nightLights.filter((l) =>
      l.id.startsWith(`light_${name}_lantern_`),
    );
    assert.equal(
      lights.length,
      plazaLamps.length +
        span.length +
        propsOf(s, 'lantern_street_').length +
        propsOf(s, 'lantern_gate_').length,
    );
    assert.ok(
      lights.every((l) => l.radius === 15 && l.intensity === 52 && l.fixture === 'street_lamp'),
    );
  }
};

const testModernArterials = (prod: WorldProduct): void => {
  const s = settlementOf(prod, 'downtown');
  const arterial = propsOf(s, 'arterial_modern_streetlight_');
  assert.ok(arterial.length >= 8, `downtown lines its avenues (${arterial.length} lamps)`);
  assert.equal(
    propsOf(s, 'arterial_urban_street_tree_').length > 0,
    true,
    'boulevard trees remain',
  );
  const gaps: number[] = [];
  let staggered = 0;
  const arterials = s.village!.lanes.filter(
    (l) => l.targetAlias === undefined && (l.rank === 'avenue' || l.rank === 'ring'),
  );
  const nearestLane = (p: WorldVillageProp) =>
    arterials.reduce((best, lane) =>
      projectOnLane(lane, p.position).gap < projectOnLane(best, p.position).gap ? lane : best,
    );
  for (const lane of arterials) {
    const on = arterial
      .filter((p) => nearestLane(p) === lane)
      .map((p) => projectOnLane(lane, p.position));
    for (const side of [1, -1]) {
      const along = on
        .filter((p) => Math.sign(p.across) === side)
        .map((p) => p.along)
        .sort((x, y) => x - y);
      for (let i = 1; i < along.length; i += 1) gaps.push(along[i]! - along[i - 1]!);
    }
    const sorted = [...on].sort((x, y) => x.along - y.along);
    for (let i = 1; i < sorted.length; i += 1) {
      if (Math.sign(sorted[i]!.across) !== Math.sign(sorted[i - 1]!.across)) staggered += 1;
    }
  }
  assert.ok(gaps.length > 0, 'arterial lamps share kerbs');
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const median = sortedGaps[Math.floor(sortedGaps.length / 2)]!;
  assert.ok(
    median >= 9 && median <= 10,
    `same-kerb pitch 9-10 m (median ${median.toFixed(2)}, ${sortedGaps.map((g) => g.toFixed(1)).join(' ')})`,
  );
  assert.ok(staggered > 0, 'opposite kerbs alternate');
  const streetlights = (s.village?.props ?? []).filter((p) => p.asset === 'modern_streetlight');
  const passLamps = streetlights.filter((p) => p.id.includes('_modern_streetlight_'));
  for (const a of passLamps) {
    for (const b of streetlights.filter((p) => p !== a)) {
      assert.ok(
        xzDist(a.position, b.position) >= LAMP_TO_LAMP_M,
        `${a.id} and ${b.id} keep ${LAMP_TO_LAMP_M} m apart`,
      );
    }
  }
  assert.ok(propsOf(s, 'side_modern_streetlight_').length > 0, 'secondary streets and alleys lit');
  const shelters = propsOf(s, 'bus_shelter_');
  for (const shelter of shelters) {
    for (const lamp of arterial) {
      assert.ok(xzDist(shelter.position, lamp.position) > 1.2, 'bus shelters keep their clearance');
    }
  }
  const lights = prod.worldState.nightLights.filter((l) => l.id.includes('modern_streetlight_'));
  assert.ok(lights.length >= arterial.length);
  assert.ok(lights.every((l) => l.radius === 14 && l.intensity === 44 && l.shadow === true));
  assert.equal(prod.worldState.maxPointLights, 24);
};

/**
 * A kerb whose preferred pose clears an existing streetlight by 4.59 m: had that pose been blocked
 * by other furniture, `placeProp` would fall back to poses 4.24, 3.84 and 3.44 m from the lamp,
 * which the fixture-spacing gate rejects.
 */
const testBlockedKerbFallbackSpacing = (): void => {
  const { clearance } = createDressingClearance(
    { entries: [], retainingWalls: [] },
    [],
    () => [],
    [],
  );
  const sample = { at: [10, -20] as const, dir: [1, 0] as const, dist: 0, totalLen: 40 };
  const curb = curbPoses(sample, 6, propSpecOf('modern_streetlight').half[1], 1);
  const lampAt = [10, curb[0]!.at[1] + 4.59] as const;
  clearance.recordGround(
    { position: [lampAt[0], 0, lampAt[1]], facingDeg: 0, footprint: [0.64, 1.36] },
    {
      id: 'existing_streetlight',
      asset: 'modern_streetlight',
      kind: 'lantern',
      position: [lampAt[0], 0, lampAt[1]],
      facingDeg: 0,
      scale: 1,
    },
  );
  const gap = (at: readonly [number, number]) => Math.hypot(at[0] - lampAt[0], at[1] - lampAt[1]);
  assert.ok(
    curb.some((pose) => gap(pose.at) < LAMP_TO_LAMP_M),
    'the kerb holds fallbacks inside the spacing',
  );
  const spacedOf = (poses: typeof curb) =>
    poses.filter((pose) => !crowdsFixture(clearance, 'modern_streetlight', pose.at));
  const spaced = spacedOf(curb);
  assert.deepEqual(spaced, [curb[0]], 'only the pose that keeps its spacing remains');
  // Rotated kerbs: the same rule holds whichever way the lane runs.
  for (const dir of [
    [0, 1],
    [-1, 0],
    [0, -1],
  ] as const) {
    const turned = curbPoses({ ...sample, dir }, 6, 0.68, -1);
    for (const pose of spacedOf(turned)) {
      assert.ok(gap(pose.at) >= LAMP_TO_LAMP_M, 'every remaining fallback keeps its spacing');
    }
  }
};

/** A pose clear of the lamp before snapping must still be judged at its planted block centre. */
const testStreetTreeSnapsBeforeLampClearance = (): void => {
  const lamp = [2.9, 0.5] as const;
  const gap = (at: readonly [number, number]) => Math.hypot(at[0] - lamp[0], at[1] - lamp[1]);
  const drifting = { at: [0.05, 0.5] as const, facingDeg: 0 };
  const steady = { at: [-0.4, 0.5] as const, facingDeg: 0 };
  assert.ok(gap(drifting.at) > STREET_CROWN_M, 'the raw pose clears the lamp crown');
  assert.ok(gap(blockCentre(drifting.at)) < STREET_CROWN_M, 'the snapped pose sits inside it');
  assert.deepEqual(
    streetTreeSpots([drifting, steady], [lamp]),
    [blockCentre(steady.at)],
    'a pose that snaps inside the lamp crown is rejected; snapped clear poses remain',
  );
};

testBlockedKerbFallbackSpacing();
testStreetTreeSnapsBeforeLampClearance();
const medieval = compileTestWorld(parseWorldSource(MEDIEVAL_SRC, 'lamp_density_probe.ashfox'));
testMedievalPlazasAndStreets(medieval);
const modernSrc = parseWorldSource(MODERN_SRC, 'urban_lamp_probe.ashfox');
const modern = compileTestWorld(modernSrc);
testModernArterials(modern);
assert.equal(
  JSON.stringify(compileTestWorld(modernSrc).settlements[0]!.village!.props),
  JSON.stringify(modern.settlements[0]!.village!.props),
  'lamp placement is deterministic',
);
console.log('lampdensity: plaza, street, arterial and alley lamp density verified');
