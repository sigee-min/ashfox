import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource } from '../../src';
import { compileWorld } from '../../src/compiler/world';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { distToSegment2d } from '../../src/compiler/world/village/contract';
import { resolveAnyTileLayer } from '../../src/export/targets/gltf/world/worldAtlas';
import { ARCH_SURFACE_ROLES } from '../../src/export/targets/gltf/world/worldAtlasPbr';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: { externalResourceFunction: (uri: string) => Promise<Uint8Array> },
  ) => Promise<{
    issues: {
      numErrors: number;
      numWarnings: number;
      messages: { code: string; message: string }[];
    };
  }>;
};

const parseGlbJson = (glb: Uint8Array) => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  return JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, dv.getUint32(12, true)).toString('utf8'),
  ) as {
    extensionsUsed?: string[];
    meshes?: { name?: string; primitives: unknown[] }[];
    nodes?: {
      name?: string;
      extensions?: { EXT_mesh_gpu_instancing?: unknown; MSFT_lod?: unknown };
    }[];
  };
};

// 1. Fortified multi-tier hillside walled city + coastal harbor town + rural farming village + sci-fi metropolis palette.
const WALLED_CITY_WORLD = `ashfox 1
world walled_city {
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/stone_chapel.ashfox" as stone_chapel;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  terrain {
    size = 256u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -20;
    edge = ocean;
    seed = 108;
    erosion { hydraulic = 0.5; thermal = 0.4; }
    hydrology { rivers = 2; lakes = true; }
  }
  region heartland {
    landform = continent;
    at = (0, 0);
    radius = 112;
    elevation = 62;
    climate = temperate;
    blend = 22;
    coastal_plain = 0.45;
    ruggedness = 0.65;
  }
  settlement high_citadel {
    at = (-36, 12);
    radius = 46;
    safe_zone = 52;
    tier = walled_city;
    fortified = true;
    palette = masonry_slate;
    plan = plaza_ring;
    center = fountain;
    dressing = high;
    vista_target = spire_beacon;
    districts = [citadel_acropolis, civic_plaza, market_ward, artisan_residential, outskirts_farmland];
    buildings {
      stone_chapel as abbey;
      tavern as crown_inn;
      thatch_cottage as ward_house;
    }
  }
  settlement river_hamlet {
    at = (48, -16);
    radius = 30;
    safe_zone = 34;
    tier = village;
    palette = timber_stone;
    plan = main_street;
    center = well;
    dressing = high;
    districts = [civic_plaza, rural_homestead, outskirts_farmland];
  }
  road royal_way {
    from = high_citadel;
    to = river_hamlet;
    width = 5;
    max_slope = 0.35;
    surface = cobble;
  }
  landmark spire_beacon {
    kind = citadel;
    at = (12, -48);
    elevation = 96;
    visibility_from = [(-36, 12)];
  }
}`;

const unit = parseWorldSource(WALLED_CITY_WORLD, 'walled_city.ashfox');
const prod = compileTestWorld(
  unit,
  { tavern: [14, 16, 12], stone_chapel: [12, 16, 14], thatch_cottage: [7, 11, 8] },
  { tavern: 'inn', stone_chapel: 'chapel', thatch_cottage: 'row_house' },
);
const bundle = buildWorldGltfBundle(prod);
const audit = evaluateWorldAudit(prod, bundle);

assert.equal(audit.passed, true, `walled_city audit failed: ${JSON.stringify(audit.hardGates)}`);

const citySettlement = prod.settlements.find((s) => s.name === 'high_citadel')!;
const city = citySettlement.village!;
const hamlet = prod.settlements.find((s) => s.name === 'river_hamlet')!.village!;

assert.equal(city.tier, 'walled_city');
assert.equal(city.fortified, true);
const cityLots = city.parcels ?? [];
assert.ok(
  citySettlement.placements.length >= 8,
  `expected real Structure placements lining the city streets, got ${citySettlement.placements.length}`,
);
assert.ok(
  cityLots.filter((lot) => lot.occupiedBy).length >= cityLots.length * 0.7,
  'city lots are cut for the buildings standing on them',
);
assert.equal(
  'synthBuildings' in city,
  false,
  'synthBuildings must never exist on compiled village',
);
assert.ok((city.fortification?.wallSegments.length ?? 0) >= 4, 'curtain wall segments generated');
assert.ok((city.fortification?.towers.length ?? 0) >= 4, 'bastion towers generated');
assert.ok((city.fortification?.gatehouses.length ?? 0) >= 1, 'road-straddling gatehouse generated');
assert.ok((city.colliders?.length ?? 0) >= 6, 'greedy Box colliders generated');
assert.ok(
  city.colliders!.every((c) => c.halfExtents.every((h) => h > 0)),
  'every Box collider has positive extents',
);

assert.equal(hamlet.tier, 'village');
assert.equal(hamlet.fortified, false);
assert.ok((hamlet.farmPlots?.length ?? 0) >= 2, 'rural farming village emits furrowed crop plots');

// Check GPU instancing, MSFT_lod, draw-call budget, and Khronos gltf-validator on city chunks.
const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
const runChecks = async () => {
  let sawCoalescedArchLod = false;
  for (const chunk of bundle.chunks) {
    assert.ok(
      chunk.meta.drawCallsLod0 <= 16,
      `chunk ${chunk.glbPath} drawCallsLod0=${chunk.meta.drawCallsLod0}`,
    );
    const doc = parseGlbJson(chunk.glbBytes);
    const scatterMeshes = (doc.meshes ?? []).filter((m) => m.name?.endsWith('_scatter'));
    for (const sm of scatterMeshes) {
      assert.ok(sm.primitives.length <= 3, `${chunk.glbPath} ${sm.name} >3 primitives`);
    }
    if (
      scatterMeshes.some((m) => m.name?.includes('_lod0_scatter')) &&
      scatterMeshes.some((m) => m.name?.includes('_lod1_scatter'))
    ) {
      sawCoalescedArchLod = true;
    }
    const rep = await validator.validateBytes(chunk.glbBytes, {
      externalResourceFunction: async (uri) => files.get(`chunks/${uri}`) ?? new Uint8Array(),
    });
    assert.equal(
      rep.issues.numErrors,
      0,
      `${chunk.glbPath}: ${JSON.stringify(rep.issues.messages)}`,
    );
  }
  assert.equal(
    sawCoalescedArchLod,
    true,
    'expected coalesced chunk scatter across LOD tiers on procedural buildings/forts',
  );
};

// 2. Genre-agnostic sci-fi / modern metropolis palette compiles cleanly with real Structure assets.
const SCIFI_METROPOLIS = `ashfox 1
world metro_sector {
  import "../structures/tower_block.ashfox" as tower_block;
  terrain { size = 256u; chunk_size = 64u; seed = 42; sea_level = 0; ocean_floor = -16; hydrology { rivers = 1; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 110; elevation = 48; climate = arid; blend = 16; ruggedness = 0.35; }
  settlement sector_alpha {
    at = (0, 0);
    radius = 68;
    tier = metropolis;
    fortified = true;
    palette = modular_alloy;
    plan = plaza_ring;
    center = fountain;
    dressing = medium;
    buildings { tower_block as sector_core; }
  }
}`;
const towerStruct = compileStructureUnits(
  'tower_block.ashfox',
  new Map([
    [
      'tower_block.ashfox',
      parseStructureSource(
        `ashfox 1
structure tower_block {
  size = (7b, 8b, 7b);
  palette { wall = "minecraft:stone_bricks"; }
  box { from = (0b, 0b, 0b); to = (6b, 7b, 6b); block = wall; }
}`,
        'tower_block.ashfox',
      ),
    ],
  ]),
  {},
  (_o, spec) => spec,
);
const metroProd = compileWorld(parseWorldSource(SCIFI_METROPOLIS, 'metro.ashfox'), {
  structures: new Map([
    [
      'tower_block',
      {
        id: 'tower_block',
        role: 'row_house',
        size: towerStruct.grid.size,
        grid: towerStruct.grid,
      },
    ],
  ]),
  file: 'metro.ashfox',
});
const metroAudit = evaluateWorldAudit(metroProd);
assert.equal(
  metroAudit.passed,
  true,
  `sci-fi metropolis audit failed: ${JSON.stringify(metroAudit.hardGates)}`,
);
const metroSettlement = metroProd.settlements[0]!;
const metro = metroSettlement.village!;
assert.equal(metro.palette, 'modular_alloy');
assert.equal(metro.tier, 'metropolis');
assert.ok(metroSettlement.placements.length >= 6);

// 3. Hard audit gates detect violations when skyline hierarchy is inverted across placed structures.
const brokenSkyline = {
  ...prod,
  structures: {
    ...(prod.structures ?? {}),
    tiny_core: { id: 'tiny_core', size: [8, 2, 8] as const },
    tall_ward: { id: 'tall_ward', size: [8, 20, 8] as const },
  },
  settlements: prod.settlements.map((s) => {
    if (s.name !== 'high_citadel' || !s.village) return s;
    const byId = new Map((s.village.parcels ?? []).map((p) => [p.id, p]));
    return {
      ...s,
      placements: s.placements.map((pl) => {
        const role = pl.parcelId ? byId.get(pl.parcelId)?.districtRole : undefined;
        const isCore = role === 'civic_plaza' || role === 'citadel_acropolis';
        return { ...pl, structure: isCore ? 'tiny_core' : 'tall_ward' };
      }),
    };
  }),
};
const brokenAudit = evaluateWorldAudit(brokenSkyline);
const skyGate = brokenAudit.hardGates.find((g) => g.id === 'skyline_hierarchy')!;
assert.equal(skyGate.passed, false, 'skyline_hierarchy gate must fail on inverted heights');

// 4. Outward winding & normal consistency on unified chunk terrain + architectural blocks.
const parcelMesh = buildVoxelRegionMesh(metroProd, -32, -32, 64, 1);
assert.ok(parcelMesh.terrain.indices.length > 0, 'emits unified settlement + terrain triangles');
for (let t = 0; t < parcelMesh.terrain.indices.length; t += 3) {
  const [i0, i1, i2] = [
    parcelMesh.terrain.indices[t]!,
    parcelMesh.terrain.indices[t + 1]!,
    parcelMesh.terrain.indices[t + 2]!,
  ];
  const p = (i: number) =>
    [
      parcelMesh.terrain.positions[i * 3]!,
      parcelMesh.terrain.positions[i * 3 + 1]!,
      parcelMesh.terrain.positions[i * 3 + 2]!,
    ] as const;
  const [a, b, c] = [p(i0), p(i1), p(i2)];
  const [e1x, e1y, e1z] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const [e2x, e2y, e2z] = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const [nx, ny, nz] = [e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x];
  const sn = [
    parcelMesh.terrain.normals[i0 * 3]!,
    parcelMesh.terrain.normals[i0 * 3 + 1]!,
    parcelMesh.terrain.normals[i0 * 3 + 2]!,
  ] as const;
  assert.ok(nx * sn[0] + ny * sn[1] + nz * sn[2] > 0, `tri ${t / 3} winding opposes normal`);
}

// 5. Gatehouses from mid-edge road approaches intersect actual perimeter segments cleanly.
const MID_EDGE_WORLD = `ashfox 1
world gate_ray_test {
  terrain { size = 256u; chunk_size = 64u; seed = 7; sea_level = 0; ocean_floor = -16; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 110; elevation = 24; climate = temperate; blend = 12; ruggedness = 0.2; }
  settlement bastion { at = (0, 0); radius = 44; safe_zone = 48; tier = walled_city; fortified = true; plan = plaza_ring; center = fountain; }
  settlement spur_a { at = (-26, 63); radius = 24; tier = hamlet; plan = main_street; center = well; }
  settlement spur_b { at = (68, 28); radius = 24; tier = hamlet; plan = main_street; center = well; }
  road spur_road_a { from = bastion; to = spur_a; width = 5; max_slope = 0.35; surface = cobble; }
  road spur_road_b { from = bastion; to = spur_b; width = 5; max_slope = 0.35; surface = cobble; }
}`;
const rayFort = compileTestWorld(parseWorldSource(MID_EDGE_WORLD, 'gateray.ashfox'), {})
  .settlements[0]!.village!.fortification!;
assert.ok(rayFort.gatehouses.length >= 2);
for (const g of rayFort.gatehouses) {
  const edgeDists = rayFort.perimeter.map((a, i) =>
    distToSegment2d(g.pos, a, rayFort.perimeter[(i + 1) % rayFort.perimeter.length]!),
  );
  assert.ok(Math.min(...edgeDists) < 0.05, `gate ${g.id} overshoots perimeter edge`);
  assert.ok(
    rayFort.wallSegments.every(
      (w) => distToSegment2d(g.pos, w.start, w.end) >= g.portalWidth * 0.4,
    ),
    `wall overlaps gate portal ${g.id}`,
  );
}

// 6. Real Structure infill blocks bake directly inside Z^3 chunk voxel terrain mesh.
assert.ok(metroSettlement.placements.length > 0);
const metroArchLayers = new Set<number>();
for (let i = 1; i < parcelMesh.terrain.uv1!.length; i += 2) {
  metroArchLayers.add(Math.round(parcelMesh.terrain.uv1![i]! * 255));
}
assert.ok(
  ARCH_SURFACE_ROLES.some((r) => metroArchLayers.has(resolveAnyTileLayer(r))),
  'placed Structure shells bake directly into chunk arch atlas layers',
);

const run = async () => {
  await runChecks();
  console.log('worldparcels tests ok');
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
