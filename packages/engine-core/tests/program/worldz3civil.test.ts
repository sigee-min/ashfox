import assert from 'node:assert/strict';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { parseWorldSource } from '../../src/project/world';
import { VILLAGE_TREE_IMPORTS, compileTestWorld } from '../support/world';
import { assertShowcaseWorldZ3Civil, assertWorldZ3Civil } from '../support/worldz3';

const HILL_RIVER_SYNTH = `ashfox 1
world z3_hill_river_probe {
${VILLAGE_TREE_IMPORTS}
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/blacksmith.ashfox" as blacksmith;
  import "../structures/timber_house.ashfox" as timber_house;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  terrain { size = 256u; chunk_size = 64u; seed = 88; sea_level = 0; ocean_floor = -18; hydrology { rivers = 2; lakes = true; } }
  region east_peak { landform = ridged_spire; at = (56, -24); radius = 78; elevation = 54; climate = tundra; blend = 20; }
  region valley { landform = continent; at = (-40, 12); radius = 112; elevation = 16; climate = temperate; blend = 22; }
  region town_ridge_bump { landform = ridged_spire; at = (-46, 24); radius = 18; elevation = 34; climate = temperate; blend = 8; }
  settlement ridge_town {
    at = (-68, 24);
    radius = 40;
    safe_zone = 44;
    flatten { blend = 16; elevation = 20; }
    plan = main_street;
    tier = town;
    palette = timber_stone;
    center = well;
    buildings {
      tavern as inn;
      blacksmith as smith;
      timber_house as hall;
      thatch_cottage as hut;
    }
  }
  settlement pass_camp {
    at = (52, -16);
    radius = 18;
    safe_zone = 22;
    flatten { blend = 10; elevation = 22; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      thatch_cottage as guard_hut { offset = (4, 0, -4); facing = west; }
    }
  }
  road high_pass {
    from = ridge_town;
    through = [(-16, 18), (8, 16), (26, 10), (38, -2)];
    to = pass_camp;
    width = 5;
    max_slope = 0.36;
    surface = cobble;
  }
  bridge river_span {
    on = high_pass;
    at = (8, 16);
    span = 22;
    width = 5;
    style = arch;
  }
}`;

// 1. Showcase worlds run one per test file (split by world so no unit sets the shard tail):
//    frostspire_basin here, thornhold_basin in worldz3thorn, aethelgard_openworld in worldz3aethel.
assertShowcaseWorldZ3Civil('frostspire_basin');

// 2. Verify synthetic hilly + river world compiles cleanly with cardinal bridges, terraces & Z3 civil.
const synthProd = compileTestWorld(parseWorldSource(HILL_RIVER_SYNTH, 'z3_hill_river.ashfox'));
assertWorldZ3Civil(synthProd, 'z3_hill_river_probe', false);
assert.ok(
  synthProd.bridges.length >= 1,
  'expected at least 1 bridge in synthetic hilly/river world',
);

// 3. Regression: bidirectional cut-and-fill pioneers both high bumps & low dips flat inside 40m radius,
//    and pioneered roads exhibit zero >=1m single-step up-down-up chatter.
const hf = synthProd.heightfield;
for (const [wx, wz] of [
  [-46, 24], // high ridge bump cut down to 20m
  [-88, 24], // low valley dip filled up to 20m
  [-68, 24], // central plaza bench
] as const) {
  const idx = worldGridIndex(hf, wx, wz);
  assert.ok(
    Math.abs(hf.heights[idx]! - 20) <= 1.0,
    `expected bidirectional cut/fill at (${wx},${wz}) to match 20m bench, got ${hf.heights[idx]}`,
  );
}
for (const r of synthProd.roads) {
  for (let i = 1; i < r.points.length - 1; i += 1) {
    const [a, b, c] = [
      Math.round(r.points[i - 1]![1]),
      Math.round(r.points[i]![1]),
      Math.round(r.points[i + 1]![1]),
    ];
    assert.ok(
      !((b - a >= 1 && c - b <= -1) || (b - a <= -1 && c - b >= 1)),
      `road ${r.name} single-step chatter at pt ${i}: ${a} -> ${b} -> ${c}`,
    );
  }
}

console.log('worldz3civil tests ok');
