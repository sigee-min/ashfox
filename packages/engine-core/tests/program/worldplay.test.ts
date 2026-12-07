import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { findWorldPath } from '../support/navpath';
import { compileNavGraph, encodeChunkNavBin } from '../../src/compiler/world/navGraph';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';

const sha256 = (data: Uint8Array | string): string =>
  crypto.createHash('sha256').update(data).digest('hex');

const PLAYABLE_WORLD = `ashfox 1
world eldermere {
  import "./inn.ashfox" as inn;
  import "./tower.ashfox" as tower;
  terrain {
    size = 256u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -18;
    seed = 55;
    erosion { hydraulic = 0.45; thermal = 0.35; }
    hydrology { rivers = 3; lakes = true; }
  }
  atmosphere {
    preset = golden_hour;
  }
  region central_basin {
    landform = basin;
    at = (0, 0);
    radius = 120;
    elevation = 76;
    climate = temperate;
    blend = 24;
  }
  settlement dawnwatch {
    at = (-48, 36);
    radius = 18;
    safe_zone = 22;
    flatten { blend = 12; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      inn as watch_inn { offset = (0, 0, 0); facing = east; }
    }
  }
  settlement north_keep {
    at = (46, -34);
    radius = 16;
    safe_zone = 20;
    flatten { blend = 10; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      tower as keep_tower { offset = (0, 0, 0); facing = south; }
    }
  }
  road high_road {
    from = dawnwatch;
    through = [(-8, 12), (22, -10)];
    to = north_keep;
    width = 5;
    max_slope = 0.25;
    surface = cobble;
  }
  bridge river_arch {
    on = high_road;
    at = (-6.8, 11.5);
    span = 18;
    width = 6;
    style = arch;
  }
  cave deep_delve {
    entrance = (18, 28);
    path = [(24, 16), (30, 4)];
    radius = 3.5;
    profile = timbered_mine;
  }
  poi east_brazier {
    asset = village_hearth;
    at = (12, 24);
    facing = north;
  }
  landmark beacon_spire {
    kind = lighthouse;
    at = (-4, -42);
    elevation = 48;
    visibility_from = [(-48, 36), (46, -34)];
  }
  zone wolf_hollow {
    bounds = ((-14, 24), (24, 56));
    danger = 3;
    patrol_routes = [[(5, 34), (13, 34), (13, 40)]];
    encounter {
      cooldown = 45;
      max_active = 4;
      entry timber_wolf { weight = 3; count = (2, 4); time = night; crowd = 3; }
      entry stone_boar { weight = 2; count = 2; time = day; }
    }
  }
}`;

const OCCLUDED_WORLD = `ashfox 1
world ridge_block {
  import "./hut.ashfox" as hut;
  terrain {
    size = 128u;
    chunk_size = 64u;
    sea_level = 0;
    ocean_floor = -16;
    seed = 9;
    erosion { hydraulic = 0.2; thermal = 0.2; }
    hydrology { rivers = 1; lakes = false; }
  }
  region wall_ridge {
    landform = ridged_spire;
    at = (0, 0);
    radius = 48;
    elevation = 96;
    climate = temperate;
    blend = 12;
  }
  settlement west_camp {
    at = (-44, 0);
    radius = 12;
    safe_zone = 16;
    flatten { blend = 8; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      hut as west_hut { offset = (0, 0, 0); facing = east; }
    }
  }
  landmark hidden_obelisk {
    kind = monolith;
    at = (44, 0);
    elevation = 4;
    visibility_from = [(-44, 0)];
  }
  zone breach_zone {
    bounds = ((-50, -8), (-36, 8));
    danger = 2;
    encounter {
      cooldown = 20;
      max_active = 2;
      entry goblin { weight = 1; count = 1; time = any; }
    }
  }
}`;

const BARREN_WORLD = `ashfox 1
world bare_isle {
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 4; }
  region primary { landform = island; at = (0, 0); radius = 54; elevation = 64; climate = temperate; }
}`;

const runTests = (): void => {
  const unit = parseWorldSource(PLAYABLE_WORLD, 'eldermere.ashfox');
  assert.equal(unit.landmarks.length, 1);
  assert.equal(unit.landmarks[0]!.kind, 'lighthouse');
  assert.equal(unit.zones.length, 1);
  assert.equal(unit.zones[0]!.encounter?.entries.length, 2);

  const prod = compileTestWorld(unit);
  const bundleA = buildWorldGltfBundle(prod);
  const bundleB = buildWorldGltfBundle(prod);
  assert.equal(bundleA.chunks.length, 16);
  for (let i = 0; i < bundleA.chunks.length; i += 1) {
    assert.ok(bundleA.chunks[i]!.navBinPath.endsWith('.nav.bin'));
    assert.ok(bundleA.chunks[i]!.navBinBytes.byteLength > 0);
    assert.equal(sha256(bundleA.chunks[i]!.navBinBytes), sha256(bundleB.chunks[i]!.navBinBytes));
  }
  assert.equal(sha256(bundleA.manifestJson), sha256(bundleB.manifestJson));

  assert.equal(prod.landmarks[0]!.sightlines.length, 2);
  assert.ok(prod.landmarks[0]!.sightlines.every((s) => s.visible));
  assert.equal(prod.worldState.timeStages.length, 4);
  assert.equal(prod.worldState.weatherPresets.length, 2);
  assert.ok(prod.worldState.nightLights.length >= 4);

  const pathRes = findWorldPath(prod.navGraph, [-48, 36], [46, -34]);
  assert.equal(pathRes.found, true);
  assert.ok(pathRes.nodeIds.length >= 2);
  assert.ok(prod.navGraph.edges.some((e) => e.kind === 'cave'));

  const zone = prod.zones[0]!;
  assert.ok(zone.spawnPoints.length > 0);
  for (const sp of zone.spawnPoints) {
    const colY = sampleVoxelColumnElevation(
      prod.heightfield.heights,
      prod.heightfield.gridSize,
      prod.heightfield.size,
      prod.heightfield.chunkSize,
      sp[0],
      sp[2],
    );
    assert.equal(sp[1], colY, 'zone spawnPoint Y must match exported voxel column elevation');
  }
  for (const route of zone.patrolRoutes) {
    for (const wp of route) {
      const colY = sampleVoxelColumnElevation(
        prod.heightfield.heights,
        prod.heightfield.gridSize,
        prod.heightfield.size,
        prod.heightfield.chunkSize,
        wp[0],
        wp[2],
      );
      assert.equal(wp[1], colY, 'patrol waypoint Y must match exported voxel column elevation');
    }
  }
  assert.deepEqual(
    zone.encounter?.entries.map((e) => [
      e.model,
      e.time,
      e.weight,
      e.countMin,
      e.countMax,
      e.crowd,
    ]),
    [
      ['timber_wolf', 'night', 3, 2, 4, 3],
      ['stone_boar', 'day', 2, 2, 2, undefined],
    ],
  );
  assert.equal(zone.encounter?.maxActive, 4);

  const audit = evaluateWorldAudit(prod, bundleA);
  assert.equal(audit.passed, true, JSON.stringify(audit.hardGates));

  const badProd = compileTestWorld(parseWorldSource(OCCLUDED_WORLD, 'bad.ashfox'));
  assert.equal(badProd.landmarks[0]!.sightlines[0]!.visible, false);
  const badAudit = evaluateWorldAudit(badProd);
  assert.equal(badAudit.passed, false);
  const losGate = badAudit.hardGates.find((g) => g.id === 'landmark_sightline');
  assert.equal(losGate?.passed, false);
  assert.equal(losGate?.suggestedFix?.target, 'hidden_obelisk');
  assert.equal(losGate?.suggestedFix?.field, 'elevation');
  assert.ok((losGate?.suggestedFix?.delta ?? 0) > 1);
  const zoneGate = badAudit.hardGates.find((g) => g.id === 'zone_safety');
  assert.equal(zoneGate?.passed, false);

  const barren = compileTestWorld(parseWorldSource(BARREN_WORLD, 'bare.ashfox'));
  assert.equal(barren.worldState.nightLights.length, 0);
  assert.equal(barren.landmarks.length, 0);
  assert.equal(barren.zones.length, 0);

  // Narrow bridge deck over water must not mark flanking open-water cells walkable
  const bridgeWaterWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world bridge_nav {
  terrain { size = 64u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region cove { landform = continent; at = (-28, 0); radius = 16; elevation = 24; climate = temperate; }
  road span_road { from = (-24, 0); to = (24, 0); width = 4; max_slope = 0.5; surface = stone; }
  bridge narrow { on = span_road; at = (0, 0); span = 20; width = 2; style = timber; }
}`,
      'bridge_nav.ashfox',
    ),
  );
  const bNav = encodeChunkNavBin(bridgeWaterWorld, -32, -32);
  const sampleWalkable = (wx: number, wz: number): boolean => {
    const gx = Math.max(0, Math.min(bNav.navRes - 1, Math.floor(((wx + 32) / 64) * bNav.navRes)));
    const gz = Math.max(0, Math.min(bNav.navRes - 1, Math.floor(((wz + 32) / 64) * bNav.navRes)));
    const bit = gz * bNav.navRes + gx;
    return ((bNav.bytes[bit >> 3]! >> (bit & 7)) & 1) === 1;
  };
  assert.equal(sampleWalkable(0, 0), true, 'center of narrow bridge deck must be walkable');
  assert.equal(sampleWalkable(0, 8.5), false, 'open water beside bridge must not be walkable');

  // Proximity edges must not pass directly through building footprints
  const blockedLinkWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world blocked_nav {
  import "./tavern.ashfox" as tavern;
  terrain { size = 64u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 4; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 80; elevation = 24; climate = temperate; blend = 0; }
  settlement center {
    at = (0, 0); radius = 12; safe_zone = 16; flatten { blend = 6; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings {
      tavern as center_hall { offset = (0, 0, 0); facing = south; }
    }
  }
  landmark west_post { kind = monolith; at = (-10, 0); elevation = 12; }
  landmark east_post { kind = monolith; at = (10, 0); elevation = 12; }
}`,
      'blocked_nav.ashfox',
    ),
  );
  const hasDirectEdge = blockedLinkWorld.navGraph.edges.some(
    (e) =>
      (e.from === 'landmark:west_post' && e.to === 'landmark:east_post') ||
      (e.from === 'landmark:east_post' && e.to === 'landmark:west_post'),
  );
  assert.equal(hasDirectEdge, false, 'proximity link must not cross through center_hall footprint');

  // Bent cave must preserve intermediate corner waypoint and clipped caves must not crash
  const bentCaveWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world cave_nav {
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 80; elevation = 24; climate = temperate; blend = 0; }
  cave bent_tunnel {
    entrance = (0, 0);
    path = [(0, 40), (40, 40)];
    radius = 3.5;
    profile = karst_cavern;
  }
}`,
      'cave_nav.ashfox',
    ),
  );
  const cavePath = findWorldPath(bentCaveWorld.navGraph, [0, 0], [40, 40]);
  assert.equal(cavePath.found, true);
  assert.ok(cavePath.waypoints.length >= 3, 'bent cave path must route through bend corner');
  assert.ok(
    cavePath.waypoints.some((w) => Math.abs(w[0]) < 1 && Math.abs(w[2] - 40) < 1),
    'bent cave waypoints must include corner near (0, 40)',
  );
  // An off-map cave is a bounds diagnostic, not a cave silently clipped from the graph.
  assert.throws(
    () =>
      parseWorldSource(
        `ashfox 1
world cave_far {
  terrain { size = 128u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  cave clipped_far { entrance = (1000, 1000); path = [(1010, 1000)]; radius = 3; profile = timbered_mine; }
}`,
        'cave_far.ashfox',
      ),
    /world\.bounds|terrain square/,
  );

  // Bent road must preserve intermediate bend waypoints instead of cutting diagonally
  const bentRoadGraph = compileNavGraph(
    bentCaveWorld.heightfield,
    [],
    [
      {
        name: 'dogleg',
        kind: 'road',
        surface: 'cobble',
        width: 4,
        actualMaxSlope: 0,
        maxSlopeLimit: 0.25,
        points: [
          [0, 24, 0],
          [0, 24, 10],
          [10, 24, 10],
          [20, 24, 10],
          [30, 24, 10],
          [40, 24, 10],
          [50, 24, 10],
          [60, 24, 10],
          [70, 24, 10],
          [80, 24, 10],
          [90, 24, 10],
          [100, 24, 10],
        ],
      },
    ],
    [],
    [],
    [],
    [],
  );
  const bendNode = bentRoadGraph.nodes.find((n) => n.id === 'road:dogleg:1');
  assert.ok(bendNode, 'bent road corner (0, 10) must be retained in navGraph');
  assert.equal(
    bentRoadGraph.edges.some(
      (e) => e.kind === 'road' && e.from === 'road:dogleg:0' && e.to !== 'road:dogleg:1',
    ),
    false,
    'road nav edge must not bypass sharp bend at index 1',
  );
};

runTests();
console.log('world gameplay tests ok');
