import { planResidents } from '../../src/compiler/world/village/residents';
import { makeEnv } from '../support/worldpaving';
import { bakeLaneCurbBorders } from '../../src/compiler/world/village/curbing';
import { wearStreets } from '../../src/compiler/world/village/streetWear';
import { planVehicles } from '../../src/compiler/world/village/vehicles';
import { applyHorizonMountainTones } from '../../src/export/targets/gltf/world/worldHorizonTone';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { columnStrata } from '../../src/export/targets/gltf/world/worldRisers';
import { resolveColumnSurface } from '../../src/export/targets/gltf/world/columnSurface';
import {
  dressModernUrban,
  dressPlaza,
  dressGates,
  lightStreets,
  lightJunctions,
} from '../../src/compiler/world/dressing/streetDress';
import assert from 'node:assert/strict';
import { resolveCivilProfiles } from '../../src/compiler/world/civilProfiles';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import { kitReferences } from '../../src/compiler/world/dressing/kits';
import { zoneItems } from '../../src/compiler/world/dressing/selection';
import { districtSelector } from '../../src/compiler/world/village/districts';
import { createRecordScope } from '../../src/project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource } from '../../src/project/world';
import { shelter, worldStructures, testWorldTrees, VILLAGE_TREE_IMPORTS } from '../support/world';
import { compileWithStdLook, STD_LOOK_LIBRARY } from '../support/look';
import { makeCtx } from '../support/dressing';

const source = `ashfox 1
module local {
 import "std/world/theme/settlements" as sizes;
 import "std/world/bridge/profiles" as bridges;
 import "std/world/dressing/kits" as decor;
 import "std/world/surface/structure" as tiles;
 import "std/world/surface/terrain" as rock;
 export design Escarpment : biome {
   tags = [rocky];
   climate = { temperature = (0, 1); humidity = (0, 1); };
   flora = [{query = {all = [fern];}; density = 0.2;}];
   strata = [rock.AlpineCliffSurface, rock.DirtSurface];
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
   lanes = [
    {use = walk; width = 1m; surface = rock.MossSurface;},
    {use = drive; width = 2m; surface = rock.DirtPathSurface;},
    {use = cycle; width = 1m; surface = rock.SidewalkPaverSurface;}
   ];
   edge = { kind = curb; height = 0.31m; surface = rock.SidewalkPaverSurface; };
   wear = 0.2;
 }
 export design Miner : resident {
  model = people.miner; tags = [worker];
  schedule = [{from = 6h; to = 14h; activity = mine;}, {from = 14h; to = 22h; activity = rest;}];
  share = 0.3;
 }
 export design Outpost : settlement_theme {
  tag = outpost;
  scale = sizes.StandardScale;
  windows = sizes.WoodPanes;
  crossings = bridges.ShallowCrossings;
  districts = [
    { id = core; radius = (0, 0.3); buildings = { all = [habitat]; }; height = (2, 5); },
    { id = edge; radius = (0.3, 1); buildings = { any = [depot, greenhouse]; }; },
  ];
  dressing = [decor.ShopfrontYard];
  palette = timber_stone;
  road = Deck; plaza = stone;
  grade = 0.1; slope = 0.2;
  vehicles = [sizes.PrivateRide]; population = [Miner];
  features = { sidewalks = true; };
  plaza_trees = { counts = (0, 0); coverage = (0, 0); };
  alley_trees = { counts = (0, 0); coverage = (0, 0); };
  yard_trees = { counts = (0, 0); coverage = (0, 0); };
 }
}`;
const file = 'world.ashfox';
const load = (text: string) => {
  const files = new Map(
    [...STD_LOOK_LIBRARY].map(([spec, body]) => [virtualLibraryLogicalPath(spec), body]),
  );
  files.set('local.ashfox', text);
  const read = (path: string) => files.get(path);
  const scope = createRecordScope(files.keys(), read, undefined, undefined, {
    file,
    imports: [{ alias: 'custom', path: './local.ashfox' }],
  });
  const profiles = resolveCivilProfiles(scope.records);
  const { ambient } = resolveWorldAmbient(file, read, scope);
  return { profiles, ambient };
};
const { profiles, ambient } = load(source);
assert.throws(
  () =>
    load(
      source.replace(
        'surface = rock.AlpineCliffSurface;',
        'surface = rock.AlpineCliffSurface; when = {height = (0m, 1m);};',
      ),
    ),
  /unconditional/,
);
assert.throws(() => load(source.replace('0m, 5m', '6m, 5m')), /Inverted terrain interval/);
import { compileSubterraneanCaves } from '../../src/compiler/world/subterranean';
const probe = parseWorldSource(
  `ashfox 1
world probe {
  import "./local.ashfox" as custom;
  terrain { size = 64u; chunk_size = 64u; }
  cave cut { entrance = (0,0,0); path = (5,0,0); profile = custom.Tunnel; }
}`,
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
assert.equal(cut?.height, 5.5);
assert.equal(cut?.section.lining, 'ArchWindowGlowSurface');
assert.equal(cut?.section.light_surface, 'ArchMossBrickSurface');
assert.throws(() => load(source.replace('(4m, 5.5m)', '(4m, 5m)')), /Invalid size range/);
assert.throws(
  () => load(source.replace('tiles.ArchMossBrickSurface', 'tiles.Missing')),
  /Unknown surface record/,
);
for (const override of [{ radius: 4 }, { height: 3 }]) {
  const caves = [{ ...probe.caves[0]!, ...override }];
  assert.throws(
    () =>
      compileSubterraneanCaves(
        profiles.cave,
        { ...probe, caves },
        new Float32Array(65 ** 2),
        65,
        64,
        1,
      ),
    /Tunnel (radius|height) in/,
  );
}
assert.equal(cut?.section.spring, 0.6);
assert.equal(cut?.lighting, 'strip');
const { themes } = profiles;
const { kits } = ambient;
const theme = themes.get('custom.Outpost', file);
assert.throws(() => load(source.replace('from = 14h', 'from = 13h')), /Overlapping schedule/);
assert.throws(() => load(source.replace('from = 14h', 'from = 22h')), /Empty activity period/);
assert.equal(theme.population[0]?.trade, 'Miner');
assert.deepEqual(theme.population[0]?.schedule[0], { from: 6, to: 14, activity: 'mine' });
assert.equal(theme.road, theme.avenue);
assert.equal(theme.road.width, 4);
assert.deepEqual(
  theme.road.lanes.map((lane) => lane.offset),
  [-1.5, 0, 1.5],
);
assert.equal(theme.scale.town.infill, 28);
const select = districtSelector(theme, [10, 10], 100)!;
assert.equal(select([40, 0, 10])?.id, 'core');
const core = select([12, 0, 15])!;
assert.ok(core.accepts(['habitat'], 2));
assert.ok(core.accepts(['habitat'], 5));
assert.ok(!core.accepts(['habitat'], 6));
assert.ok(!core.accepts(['depot'], 3));
assert.ok(select([10, 0, 110])?.accepts(['depot'], 10));
assert.equal(select([10, 0, 111]), undefined);
const { env, village } = makeCtx();
const yard = (active: typeof theme, tags: string[]) =>
  zoneItems({ env: { ...env, kits }, village: { ...village, theme: active } }, 'yard', tags);
assert.deepEqual(yard(theme, ['cottage']), []);
assert.ok(yard(themes.get('TownTheme'), ['cottage']).length);
assert.equal(yard(theme, ['shopfront'])[0]?.asset, 'wall_lantern');
assert.ok(!kitReferences(kits, theme.dressing).fixtures.has('village_woodpile'));
assert.throws(() => load(source.replace('0.3, 1', '0.3, 0.1')), /Invalid district/);
assert.throws(
  () => load(source.replace('decor.ShopfrontYard', 'decor.ShopfrontYard, decor.ShopfrontYard')),
  /Repeated dressing kit/,
);

const ctx = makeCtx({ village: { theme } });
dressPlaza(ctx, []);
dressGates(ctx);
lightJunctions(ctx);
lightStreets(ctx);
dressModernUrban(ctx, []);
assert.deepEqual(ctx.props, []);

const unit = parseWorldSource(
  `ashfox 1
world base {
  import "./local.ashfox" as custom;
  import "./warehouse.ashfox" as warehouse;
  ${VILLAGE_TREE_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 19; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  settlement colony {
    at = (0,0); radius = 40; theme = custom.Outpost; tier = town;
    flatten { elevation = 18; blend = 10; }
    buildings { warehouse as store; }
  }
}`,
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
assert.equal(product.curbProfile.height, themes.boulevard.curb);

assert.equal(settlement.theme?.tag, 'outpost');
assert.equal(settlement.placements[0]?.structure, 'warehouse');
assert.equal(settlement.village?.parcels?.[0]?.districtName, 'edge');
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
assert.equal(worker.model, 'miner');
const { lifeModels } = themes.imports(unit, file);
assert.ok(lifeModels.has('people.miner'));
assert.ok(!lifeModels.has('flock_bird'));
assert.deepEqual(
  worker.loops.map((loop) => [loop.stages, loop.stops[1]?.activity, loop.points[1]]),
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
  loops.map((loop) => loop.points),
  [
    [
      [0, 0, 0],
      [20, 0, 0],
    ],
  ],
);
const base = product.heightfield;
const strips = new Set(
  Object.keys(base.roadTiles!).map(
    (key) => resolveColumnSurface(base, Number(key), { wx: 0, wz: 0, y: 0, seed: 0 }).tile,
  ),
);
assert.deepEqual(strips, new Set(['moss', 'dirt_path', 'sidewalk_paver']));
const id = base.biomeProfiles.findIndex((profile) => profile.id === 'Escarpment');
assert.ok(id >= 0);
assert.ok(base.biomes.includes(id));
assert.equal(product.flora.habitats.Escarpment?.[0]?.density, 0.2);
assert.deepEqual(base.biomeProfiles[id]?.strata, ['alpine_cliff', 'dirt']);
assert.throws(
  () => load(source.replace('temperature = (0, 1)', 'temperature = (0.6, 0.4)')),
  /Invalid climate interval/,
);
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
assert.equal(sample(35), 'moss');
assert.equal(sample(36), 'dirt');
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
  const env: ReturnType<typeof makeEnv> = {
    ...makeEnv(33, 32),
    roadTiles: {},
    curbProfile: { height: 0, cells: {} },
  };
  const edge = { kind, height: kind === 'curb' ? 0.31 : 0, surface: 'moss' };
  const active = {
    ...theme,
    features: { ...theme.features, sidewalks: false },
    road: { ...theme.road, edge },
  };
  bakeLaneCurbBorders({ theme: active, entries: [] }, stripLane, env, {});
  if (kind === 'none') assert.equal(env.roadMask[edgeCell], 0);
  else {
    assert.equal(env.roadTiles![edgeCell]?.verge, verge);
    assert.equal(env.roadTiles![edgeCell]?.tile, 'moss');
  }
  if (kind === 'curb') assert.equal(env.curbProfile!.cells[edgeCell], 0.31);
}

const weathered = (wear: number) => {
  const env = makeEnv(33, 32);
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
    env,
    {},
  );
  return env.roadMask.filter((mask) => mask > 0).length;
};
assert.equal(weathered(0), 0);
const partial = weathered(theme.road.wear);
assert.ok(partial > 0 && partial < weathered(1));
assert.equal(weathered(0.2), partial);
