import assert from 'node:assert/strict';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import { resolveCivilProfiles } from '../../src/compiler/world/civilProfiles';
import { kitReferences } from '../../src/compiler/world/dressing/kits';
import { zoneItems } from '../../src/compiler/world/dressing/selection';
import {
  dressGates,
  dressModernUrban,
  dressPlaza,
  lightJunctions,
  lightStreets,
} from '../../src/compiler/world/dressing/streetDress';
import { compileSubterraneanCaves } from '../../src/compiler/world/subterranean';
import { bakeLaneCurbBorders } from '../../src/compiler/world/village/curbing';
import { districtSelector } from '../../src/compiler/world/village/districts';
import { planResidents } from '../../src/compiler/world/village/residents';
import { wearStreets } from '../../src/compiler/world/village/streetWear';
import { planVehicles } from '../../src/compiler/world/village/vehicles';
import { resolveColumnSurface } from '../../src/export/targets/gltf/world/columnSurface';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { applyHorizonMountainTones } from '../../src/export/targets/gltf/world/worldHorizonTone';
import { columnStrata } from '../../src/export/targets/gltf/world/worldRisers';
import { createRecordScope } from '../../src/project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource } from '../../src/project/world';
import { makeCtx } from '../support/dressing';
import { compileWithStdLook, STD_LOOK_LIBRARY } from '../support/look';
import { shelter, testWorldTrees, VILLAGE_TREE_IMPORTS, worldStructures } from '../support/world';
import { makeEnv } from '../support/worldpaving';

const source = `ashfox 1
module local {
  import "std/world/theme/settlements" as sizes; import "std/world/bridge/profiles" as bridges;
  import "std/world/dressing/kits" as decor; import "std/world/surface/structure" as tiles; import "std/world/surface/terrain" as rock;
  export design Escarpment : biome {
    tags = [rocky]; climate = { temperature = (0, 1); humidity = (0, 1); };
    flora = [{query = {all = [fern];}; density = 0.2;}]; strata = [rock.AlpineCliffSurface, rock.DirtSurface];
    surfaces = [
      { surface = rock.MossSurface; when = { distance_to_water = (0m, 5m); moisture = (0.1, 1); }; },
      { surface = rock.DirtSurface; when = { slope = (0deg, 30deg); height = (0m, 10m); noise = (-1, 1); }; },
      { surface = rock.AlpineCliffSurface; }
    ];
    horizon = #224466;
  }
  export design Tunnel : cave_profile {
    lining = tiles.ArchWindowGlowSurface; light_surface = tiles.ArchMossBrickSurface;
    radius_range = (2m, 3.5m); height_range = (4m, 5.5m); height = 5.5m; shape = arch; spring = 0.6; lighting = strip;
  }
  export design Deck : road_profile {
    lanes = [{use = walk; width = 1m; surface = rock.MossSurface;}, {use = drive; width = 2m; surface = rock.DirtPathSurface;}, {use = cycle; width = 1m; surface = rock.SidewalkPaverSurface;}];
    edge = { kind = curb; height = 0.31m; surface = rock.SidewalkPaverSurface; }; wear = 0.2;
  }
  export design Miner : resident {
    model = people.miner; tags = [worker];
    schedule = [{from = 6h; to = 14h; activity = mine;}, {from = 14h; to = 22h; activity = rest;}]; share = 0.3;
  }
  export design Outpost : settlement_theme {
    tag = outpost; scale = sizes.StandardScale; windows = sizes.WoodPanes; crossings = bridges.ShallowCrossings;
    districts = [{ id = core; radius = (0, 0.3); buildings = { all = [habitat]; }; height = (2, 5); }, { id = edge; radius = (0.3, 1); buildings = { any = [depot, greenhouse]; }; }];
    dressing = [decor.ShopfrontYard]; palette = timber_stone; road = Deck; plaza = stone; grade = 0.1; slope = 0.2;
    vehicles = [sizes.PrivateRide]; population = [Miner]; features = { sidewalks = true; };
    plaza_trees = { counts = (0, 0); coverage = (0, 0); }; alley_trees = { counts = (0, 0); coverage = (0, 0); }; yard_trees = { counts = (0, 0); coverage = (0, 0); };
  }
}`;
const file = 'world.ashfox';
const load = (text: string) => {
  const files = new Map(
    [...STD_LOOK_LIBRARY].map(([spec, body]) => [virtualLibraryLogicalPath(spec), body]),
  );
  files.set('local.ashfox', text);
  const read = (p: string) => files.get(p);
  const scope = createRecordScope(files.keys(), read, undefined, undefined, {
    file,
    imports: [{ alias: 'custom', path: './local.ashfox' }],
  });
  return {
    profiles: resolveCivilProfiles(scope.records),
    ambient: resolveWorldAmbient(file, read, scope).ambient,
  };
};
const { profiles, ambient } = load(source);

for (const [from, to, pat] of [
  [
    'surface = rock.AlpineCliffSurface;',
    'surface = rock.AlpineCliffSurface; when = {height = (0m, 1m);};',
    /unconditional/,
  ],
  ['0m, 5m', '6m, 5m', /Inverted terrain interval/],
  ['(4m, 5.5m)', '(4m, 5m)', /Invalid size range/],
  ['tiles.ArchMossBrickSurface', 'tiles.Missing', /Unknown surface record/],
  ['from = 14h', 'from = 13h', /Overlapping schedule/],
  ['from = 14h', 'from = 22h', /Empty activity period/],
  ['0.3, 1', '0.3, 0.1', /Invalid district/],
  ['decor.ShopfrontYard', 'decor.ShopfrontYard, decor.ShopfrontYard', /Repeated dressing kit/],
  ['temperature = (0, 1)', 'temperature = (0.6, 0.4)', /Invalid climate interval/],
] as const) {
  assert.throws(() => load(source.replace(from, to)), pat);
}

const probe = parseWorldSource(
  `ashfox 1\nworld probe {\n  import "./local.ashfox" as custom;\n  terrain { size = 64u; chunk_size = 64u; }\n  cave cut { entrance = (0,0,0); path = (5,0,0); profile = custom.Tunnel; }\n}`,
  file,
);
const [cut] = compileSubterraneanCaves(
  profiles.cave,
  probe,
  new Float32Array(65 ** 2).fill(20),
  65,
  64,
  1,
).caves;
assert.deepEqual(
  [
    cut?.height,
    cut?.section.lining,
    cut?.section.light_surface,
    cut?.section.spring,
    cut?.lighting,
  ],
  [5.5, 'ArchWindowGlowSurface', 'ArchMossBrickSurface', 0.6, 'strip'],
);
for (const override of [{ radius: 4 }, { height: 3 }]) {
  assert.throws(
    () =>
      compileSubterraneanCaves(
        profiles.cave,
        { ...probe, caves: [{ ...probe.caves[0]!, ...override }] },
        new Float32Array(65 ** 2),
        65,
        64,
        1,
      ),
    /Tunnel (radius|height) in/,
  );
}

const { themes } = profiles;
const { kits } = ambient;
const theme = themes.get('custom.Outpost', file);
assert.equal(theme.population[0]?.trade, 'Miner');
assert.deepEqual(theme.population[0]?.schedule[0], { from: 6, to: 14, activity: 'mine' });
assert.equal(theme.road, theme.avenue);
assert.equal(theme.road.width, 4);
assert.deepEqual(
  theme.road.lanes.map((l) => l.offset),
  [-1.5, 0, 1.5],
);
assert.equal(theme.scale.town.infill, 28);

const select = districtSelector(theme, [10, 10], 100)!;
const core = select([12, 0, 15])!;
assert.equal(select([40, 0, 10])?.id, 'core');
assert.ok(
  core.accepts(['habitat'], 2) &&
    core.accepts(['habitat'], 5) &&
    !core.accepts(['habitat'], 6) &&
    !core.accepts(['depot'], 3),
);
assert.ok(select([10, 0, 110])?.accepts(['depot'], 10) && select([10, 0, 111]) === undefined);

const { env, village } = makeCtx();
const yard = (active: typeof theme, tags: string[]) =>
  zoneItems({ env: { ...env, kits }, village: { ...village, theme: active } }, 'yard', tags);
assert.deepEqual(yard(theme, ['cottage']), []);
assert.ok(yard(themes.get('TownTheme'), ['cottage']).length);
assert.equal(yard(theme, ['shopfront'])[0]?.asset, 'wall_lantern');
assert.ok(!kitReferences(kits, theme.dressing).fixtures.has('village_woodpile'));

const ctx = makeCtx({ village: { theme } });
dressPlaza(ctx, []);
dressGates(ctx);
lightJunctions(ctx);
lightStreets(ctx);
dressModernUrban(ctx, []);
assert.deepEqual(ctx.props, []);

const unit = parseWorldSource(
  `ashfox 1\nworld base {\n  import "./local.ashfox" as custom;\n  import "./warehouse.ashfox" as warehouse;\n  ${VILLAGE_TREE_IMPORTS}\n  terrain { size = 128u; chunk_size = 64u; seed = 19; sea_level = -20; hydrology { rivers = 0; lakes = false; } }\n  settlement colony { at = (0,0); radius = 40; theme = custom.Outpost; tier = town; flatten { elevation = 18; blend = 10; } buildings { warehouse as store; } }\n}`,
  file,
);
const build = (tag: string) =>
  compileWithStdLook(
    unit,
    {
      file,
      trees: testWorldTrees(unit),
      structures: worldStructures(
        { ...unit, entryImports: unit.entryImports.filter((i) => i.alias !== 'custom') },
        { 'worlds/warehouse.ashfox': shelter('warehouse', 8, 8, 8, tag) },
      ),
    },
    ambient,
    profiles,
  );
const product = build('depot');
const settlement = product.settlements[0]!;
assert.ok(Object.keys(product.curbProfile.cells).length > 0);
assert.deepEqual([...new Set(Object.values(product.curbProfile.cells))], [0.31]);
assert.deepEqual(
  [
    product.curbProfile.height,
    settlement.theme?.tag,
    settlement.placements[0]?.structure,
    settlement.village?.parcels?.[0]?.districtName,
  ],
  [themes.boulevard.curb, 'outpost', 'warehouse', 'edge'],
);
assert.throws(() => build('habitat'), /district/);

const scheduled = planResidents(
  {
    ...settlement,
    placements: [[], ['mine'], ['rest']].map((activities, i) => ({
      ...settlement.placements[0]!,
      alias: 'site' + i,
      building: { tags: [], activities },
      doorThreshold: [i, 0] as const,
    })),
  },
  () => ({
    cellAt: (x) => x,
    pointOf: (x) => [x, 0, 0],
    isOpen: () => true,
    isPaved: () => true,
    patchFrom: () => new Set([0, 1, 2]),
    pathTo: (a, b) => [a, b],
  }),
  product.fixtures,
);
const worker = scheduled.find((r) => r.home === 'site0')!;
const { lifeModels } = themes.imports(unit, file);
assert.ok(
  worker.model === 'miner' && lifeModels.has('people.miner') && !lifeModels.has('flock_bird'),
);
assert.deepEqual(
  worker.loops.map((l) => [l.stages, l.stops[1]?.activity, l.points[1]]),
  [
    [['dawn', 'noon'], 'mine', [1, 0, 0]],
    [['golden_hour'], 'rest', [2, 0, 0]],
  ],
);
assert.equal(scheduled.find((r) => r.home === 'site1')?.loops.length, 1);

const loops = planVehicles({
  ...settlement,
  village: {
    ...settlement.village!,
    lanes: [
      {
        id: 'deck',
        rank: 'avenue',
        width: 4,
        points: [
          [0, 0, 0],
          [20, 0, 0],
        ],
      },
    ],
  },
});
assert.deepEqual(
  loops.map((l) => l.points),
  [
    [
      [0, 0, 0],
      [20, 0, 0],
    ],
  ],
);

const base = product.heightfield;
assert.deepEqual(
  new Set(
    Object.keys(base.roadTiles!).map(
      (k) => resolveColumnSurface(base, Number(k), { wx: 0, wz: 0, y: 0, seed: 0 }).tile,
    ),
  ),
  new Set(['moss', 'dirt_path', 'sidewalk_paver']),
);
const id = base.biomeProfiles.findIndex((p) => p.id === 'Escarpment');
assert.ok(id >= 0 && base.biomes.includes(id));
assert.equal(product.flora.habitats.Escarpment?.[0]?.density, 0.2);
assert.deepEqual(base.biomeProfiles[id]?.strata, ['alpine_cliff', 'dirt']);

const hf = {
  ...base,
  gridSize: 8,
  cellSize: 1,
  seaLevel: 0,
  heights: new Float32Array(64),
  waterLevel: new Float32Array(64),
  moisture: new Float32Array(64).fill(0.5),
  roadMask: new Float32Array(64),
  biomes: new Uint8Array(64).fill(id),
  normals: new Float32Array(3 * 64).fill(1),
};
hf.waterLevel[0] = 1;
const sample = (i: number) =>
  resolveColumnSurface(hf, i, { wx: i % 8, wz: Math.floor(i / 8), seed: 17, y: 0 }).tile;
assert.deepEqual([sample(35), sample(36)], ['moss', 'dirt']);
hf.normals[36 * 3 + 1] = 0.5;
assert.equal(sample(36), 'alpine_cliff');

const table = sourceTable(product);
assert.deepEqual(columnStrata(table, table.index('moss'), id), [
  table.index('alpine_cliff'),
  table.index('dirt'),
]);
const mesh = {
  positions: [0, 50, 0, 0, 50, 1, 1, 50, 1, 1, 50, 0],
  normals: [0, 1, 0],
  entries: Array(4).fill([...table.horizon][0]),
  indices: [0, 1, 2, 0, 2, 3],
};
const colors: (readonly number[])[] = [];
applyHorizonMountainTones({ ...product, heightfield: hf }, mesh, {
  addColor: (rgb) => colors.push(rgb) - 1,
});
for (const entry of mesh.entries) assert.deepEqual(colors[entry], [34, 68, 102]);

const stripLane = {
  id: 'cross',
  width: 4,
  points: [
    [-12, 12, 0],
    [12, 12, 0],
  ],
} as const;
const edgeCell = 18 * 33 + 16;
for (const [kind, verge] of [
  ['curb', 'curb'],
  ['gutter', 'drain'],
  ['shoulder', 'none'],
  ['none', undefined],
] as const) {
  const e: ReturnType<typeof makeEnv> = {
    ...makeEnv(33, 32),
    roadTiles: {},
    curbProfile: { height: 0, cells: {} },
  };
  const active = {
    ...theme,
    features: { ...theme.features, sidewalks: false },
    road: { ...theme.road, edge: { kind, height: kind === 'curb' ? 0.31 : 0, surface: 'moss' } },
  };
  bakeLaneCurbBorders({ theme: active, entries: [] }, stripLane, e, {});
  if (kind === 'none') assert.equal(e.roadMask[edgeCell], 0);
  else
    assert.deepEqual(
      [e.roadTiles![edgeCell]?.verge, e.roadTiles![edgeCell]?.tile],
      [verge, 'moss'],
    );
  if (kind === 'curb') assert.equal(e.curbProfile!.cells[edgeCell], 0.31);
}

const weathered = (wear: number) => {
  const e = makeEnv(33, 32);
  const road = { ...theme.road, wear };
  wearStreets(
    {
      at: [0, 0],
      radius: 16,
      center: 'none',
      plazaCenter: [0, 0],
      plazaRadius: 4,
      theme: { ...theme, road, avenue: road },
    },
    [stripLane],
    [],
    [],
    e,
    {},
  );
  return e.roadMask.filter((m) => m > 0).length;
};
assert.equal(weathered(0), 0);
const partial = weathered(theme.road.wear);
assert.ok(partial > 0 && partial < weathered(1) && weathered(0.2) === partial);
