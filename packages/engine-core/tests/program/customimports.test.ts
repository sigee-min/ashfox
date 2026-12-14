import { testStructureCatalog } from '../support/look';
import { loadStdLibsCached } from '../support/showcasecache';
import assert from 'node:assert/strict';
import { sealModelWorkspace } from '../../src/compiler/directory/modelWorkspace';
import { selectCustomEntry, buildStandaloneWorkspace } from '../../src/project/directory/slice';
import { DEFAULT_WORKSPACE_LIMITS } from '../../src/project/workspace';
import {
  emptyWorkspaceLock,
  projectLocalWorkspaceLock,
  sealWorkspaceCandidate,
} from '../../src/project/workspace/seal';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { compileDirectoryWorkspace } from '../support/camera';

const prop = (specifier: string) => `ashfox 1
model prop {
  import "${specifier}" as kit;
  import "rigs/fur" as riglib;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = riglib.UnitSkel;
  surface paint : kit.BoxSkin {
    material = opaque;
    texture t {
      density = 1; atlas = (64px, 64px); background = bg; background_alpha = 255;
      palette { bg = #ffffff; fillc = (#557788, #88aabb, #aaccee); }
      chart shaft box { fill = fillc; }
    }
  }
  use kit.Pillar as p { skeleton = riglib.UnitRig; skin = paint; }
}`;

const rig = `ashfox 1
module kit {
  export rig contract UnitRig {
    handedness = right;
    joint root { role = root; channels = rotation; }
  }
  export skeleton UnitSkel implements UnitRig {
    bind root { parent_origin = (0u, 0u, 0u); }
  }
}`;

const kit = (height: number) => `ashfox 1
module kit {
  import "rigs/fur" as riglib;
  export surface contract BoxSkin { chart shaft box { coverage = opaque; } material = opaque; }
  export component Pillar {
    requires rig skeleton : riglib.UnitRig;
    requires surface skin : BoxSkin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube shaft { origin = (-2u, 0u, -2u); size = (4u, ${height}u, 4u); surface = skin.shaft; }
      }
    }
  }
}`;

const house = `ashfox 1
structure house {
  import "../models/prop.ashfox" as prop;
  size = (5b, 5b, 5b);
  palette { post = asset(prop, "minecraft:oak_planks"); }
  set { at = (2b, 1b, 2b); block = post; facing = north; }
}`;

type Mode = 'direct' | 'embedded' | 'both';
type Missing = 'none' | 'shared' | 'rigs';

const fixturePackages = (mode: Mode, local: boolean, missing: Missing) => {
  const module = { subpath: './fur', path: 'kit.ashfox' };
  const base = { format: 'ashfox-package', version: 1 };
  const packages = [
    {
      name: 'props',
      root: 'assets/models',
      manifest: {
        ...base,
        entries: mode === 'embedded' ? [] : [{ name: 'prop', path: 'prop.ashfox' }],
        modules: [
          ...(mode === 'embedded' ? [{ subpath: './prop', path: 'prop.ashfox' }] : []),
          ...(local ? [module] : []),
        ],
        dependencies: [
          { name: 'rigs' },
          ...(!local && missing !== 'shared' ? [{ name: 'shared' }] : []),
        ],
      },
    },
  ];
  if (mode !== 'direct')
    packages.push({
      name: 'buildings',
      root: 'assets/structures',
      manifest: {
        ...base,
        entries: [{ name: 'house', path: 'house.ashfox' }],
        modules: [],
        dependencies: [],
      },
    });
  if (!local)
    packages.push({
      name: 'shared',
      root: 'assets/module/shared',
      manifest: {
        ...base,
        entries: [],
        modules: [module],
        dependencies: missing === 'rigs' ? [] : [{ name: 'rigs' }],
      },
    });
  packages.push({
    name: 'rigs',
    root: 'assets/module/rigs',
    manifest: { ...base, entries: [], modules: [module], dependencies: [] },
  });
  return packages;
};

const compile = (
  mode: Mode,
  target: string,
  missing: Missing = 'none',
  height = 10,
  mounted?: string,
  module?: string,
  scatter = false,
) => {
  const embedded = mode !== 'direct';
  const local = target.startsWith('./');
  const packages = fixturePackages(mode, local, missing);
  if (scatter) packages[0]!.manifest.modules.push({ subpath: './cup', path: 'cup.ashfox' });
  if (module)
    packages
      .find((p) => p.name === 'buildings')!
      .manifest.modules.push({ subpath: './decor', path: 'decor.ashfox' });
  const config = {
    format: 'ashfox-workspace',
    version: 1,
    name: 'test',
    packages,
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  };
  return compileDirectoryWorkspace(JSON.stringify(config), [
    {
      path: 'assets/models/prop.ashfox',
      source: mounted
        ? prop(target).replace(
            'settings {',
            'traits { mount = wall; tags = [plaque]; contact = metal; } settings {',
          )
        : prop(target),
    },
    ...(scatter
      ? [
          {
            path: 'assets/models/cup.ashfox',
            source: prop(target)
              .replace('model prop', 'model cup')
              .replace('#557788', '#bb8855')
              .replace(
                'settings {',
                'traits {mount = surface; tags = [cup]; contact = glass;} anchor wick : std.toggle_light { at = (1u,8u,0u); color = "#ffcc88"; default_on = false; } anchor brew : std.station { at = (0u,4u,0u); facing = north; station_kind = "tea"; } settings {',
              ),
          },
        ]
      : []),
    { path: 'assets/module/rigs/kit.ashfox', source: rig },
    {
      path: local ? 'assets/models/kit.ashfox' : 'assets/module/shared/kit.ashfox',
      source: kit(height),
    },
    ...(module ? [{ path: 'assets/structures/decor.ashfox', source: module }] : []),
    ...(embedded ? [{ path: 'assets/structures/house.ashfox', source: mounted ?? house }] : []),
  ]);
};

const compare = (target: string, height: number) => {
  const direct = compile('direct', target, 'none', height);
  assert.ok(direct.ok, JSON.stringify(direct.ok ? [] : direct.diagnostics));
  const embedded = compile('embedded', target, 'none', height);
  assert.ok(embedded.ok, JSON.stringify(embedded.ok ? [] : embedded.diagnostics));
  const model = direct.products.find((p) => p.kind === 'model');
  const structure = embedded.products.find((p) => p.kind === 'structure');
  assert.ok(model && structure);
  const [placed] = Object.values(structure.structure.customModels);
  assert.deepEqual(placed.scene, model.model.scene);
  return placed.scene;
};

assert.notDeepEqual(compare('shared/fur', 10), compare('shared/fur', 12));
compare('./kit.ashfox', 10);
const both = compile('both', 'shared/fur');
assert.ok(both.ok, JSON.stringify(both.ok ? [] : both.diagnostics));
assert.equal(both.products.length, 2);
for (const mode of ['direct', 'embedded'] as const) {
  for (const missing of ['shared', 'rigs'] as const) {
    const result = compile(mode, 'shared/fur', missing);
    assert.ok(!result.ok);
    assert.equal(result.diagnostics[0]?.code, 'workspace.import.undeclared_dependency');
    assert.equal(
      result.diagnostics[0]?.file,
      missing === 'shared' ? 'assets/models/prop.ashfox' : 'assets/module/shared/kit.ashfox',
    );
  }
}

// A design-supplied palette key must preserve the custom asset behind its fallback state.
const model = both.products.find((product) => product.kind === 'model');
assert.ok(model);
const rules = 'ashfox 1 module rules { export design Tree { material: string = "post"; } }';
const compilePost = (source: string) =>
  compileStructureUnits(
    testStructureCatalog,
    'house.ashfox',
    new Map([
      ['house.ashfox', parseStructureSource(source, 'house.ashfox')],
      ['./rules', parseStructureSource(rules, './rules')],
    ]),
    { 'house.ashfox#prop': model.model },
    (_owner, spec) => spec,
  ).grid;
const referencedHouse = house
  .replace('structure house {', 'structure house { import "./rules" as rules;')
  .replace('block = post', 'block = rules.Tree.material');
const directGrid = compilePost(house);
assert.equal(directGrid.customPlacements.length, 1);
assert.deepEqual(compilePost(referencedHouse), directGrid);

// A local module goes through the same seal with or without directory selection.
{
  const path = 'rig.ashfox';
  const { manifest, packages } = buildStandaloneWorkspace({ entries: [], filePaths: [path] });
  const lock = emptyWorkspaceLock();
  const projected = projectLocalWorkspaceLock({ ...manifest, packages: [] }, new Map(), new Map());
  assert.deepEqual(projected, { ok: true, value: lock });
  assert.notEqual(lock.packages, emptyWorkspaceLock().packages);
  for (const source of [rig, 'invalid']) {
    const files = [{ path, source }];
    const local = sealWorkspaceCandidate(
      { manifest, files: [], lock },
      files,
      manifest,
      DEFAULT_WORKSPACE_LIMITS,
    );
    const selected = sealModelWorkspace(packages, files, new Set());
    assert.deepEqual(selected, local);
    assert.equal(selected.ok, source === rig);
    if (selected.ok) {
      assert.equal(selected.value.lock.packages.length, 1);
      assert.deepEqual({ ...selected.value.lock, packages: [] }, lock);
    }
    assert.deepEqual(lock.packages, []);
  }
}

for (const count of [64, 128]) {
  const paths = Array.from({ length: count }, (_, i) => `prop${i}.ashfox`);
  const [base] = buildStandaloneWorkspace({ entries: [], filePaths: paths }).packages;
  assert.ok(base);
  let visits = 0;
  const modules = paths.map((path, i) => ({
    subpath: `./p${i}`,
    get path() {
      visits++;
      return path;
    },
  }));
  const packages = [{ ...base, manifest: { ...base.manifest, modules } }];
  for (const path of paths) {
    const selected = selectCustomEntry(packages, path, 'prop', [path]);
    const manifest = selected.packages[0]!.manifest;
    assert.deepEqual(manifest.entries, [{ name: 'prop', path }]);
    assert.deepEqual(manifest.modules, []);
  }
  assert.ok(visits <= 4 * count, `${visits} module visits for ${count} models`);
  const reordered = selectCustomEntry(packages, paths[0]!, 'prop', paths.slice(0, 4).reverse());
  assert.deepEqual(reordered.packages[0]!.manifest.modules, modules.slice(1, 4));
}

const entry = 'assets/structures/lodge.ashfox';
const lodge = `ashfox 1 structure lodge {
  import "std/asset/notice_board" as board;
  size = (15b, 8b, 15b);
  palette { oak = "minecraft:oak_planks"; sign = asset(board, "minecraft:lantern[hanging=true]"); }
  floor ground { y = 0b; height = 6b;
    room hall { from = (1b, 1b); size = (13b, 13b); kind = hall; floor = oak; wall = oak; ceiling = oak;
      interior {
        dna { arch = rustic; organic = 0; }
        architecture { floor_pattern = plank; baseboard = none; wainscot = none; ceiling = flat; }
        chandelier hanging { on = center; asset = sign; drop = 1; }
      }
    }
  }
}`;
const config = buildStandaloneWorkspace({
  entries: [{ name: 'lodge', path: entry }],
  filePaths: [entry],
});
const interior = compileDirectoryWorkspace(
  config.configJson,
  [{ path: entry, source: lodge }],
  loadStdLibsCached(),
);
assert.ok(interior.ok, interior.ok ? '' : JSON.stringify(interior.diagnostics));
assert.equal(interior.products.length, 1);
const mounted = interior.products[0]!;
assert.ok(mounted.kind === 'structure');
assert.ok(mounted.structure.customModels[entry + '#board']);
assert.ok(mounted.structure.bakedMesh.instances.some((i) => i.assetKey === entry + '#board'));
assert.equal(mounted.structure.grid.interiors![0]!.custom_mounts.length, 1);

const recordFiles = ['one', 'two'].map((name) => ({
  path: 'assets/module/' + name + '.ashfox',
  source:
    'ashfox 1 module ' +
    name +
    ' { export design Finish { floor: string = "oak"; } export design Brook : ambience_preset { layers = []; } }',
}));
const cabin = {
  path: 'assets/structures/cabin.ashfox',
  source: `ashfox 1 structure cabin {
   import "../module/two.ashfox" as two;
   size=(5b,4b,5b);
   palette { oak = "minecraft:oak_planks"; }
   box { from=(0b,0b,0b); to=(4b,0b,4b); block=two.Finish.floor; }
  }`,
};
const recordConfig = buildStandaloneWorkspace({
  entries: [
    { name: 'lodge', path: entry },
    { name: 'cabin', path: cabin.path },
  ],
  filePaths: [entry, cabin.path, ...recordFiles.map((f) => f.path)],
});
const checkRecords = (aliases: string[]) =>
  compileDirectoryWorkspace(
    recordConfig.configJson,
    [
      {
        path: entry,
        source: lodge
          .replace('floor = oak;', 'floor = one.Finish.floor;')
          .replace(
            'structure lodge {',
            'structure lodge { ' +
              aliases
                .map((name) => 'import "../module/' + name + '.ashfox" as ' + name + ';')
                .join(' '),
          ),
      },
      cabin,
      ...recordFiles,
    ],
    loadStdLibsCached(),
  );
const duplicate = checkRecords(['one', 'two']);
assert.ok(!duplicate.ok);
assert.equal(duplicate.diagnostics[0]?.code, 'record.duplicate');
assert.match(duplicate.diagnostics[0]!.message, /one\.ashfox.*two\.ashfox/);
const isolated = checkRecords(['one']);
assert.ok(isolated.ok, isolated.ok ? '' : JSON.stringify(isolated.diagnostics));

const wallHost = house
  .replace('size = (5b, 5b, 5b);', 'size = (9b, 7b, 9b);')
  .replace('palette {', 'palette { oak = "minecraft:oak_planks";')
  .replace(
    'set { at = (2b, 1b, 2b); block = post; facing = north; }',
    `floor f { y = 0b; height = 6b;
  room r { from = (0b, 0b); size = (9b, 9b); kind = living; floor = oak; wall = oak; ceiling = oak;
    interior { mount plaque { asset = post; } }
  }
}`,
  );
const placedWall = compile('embedded', 'shared/fur', 'none', 10, wallHost);
assert.ok(placedWall.ok, JSON.stringify(placedWall.ok ? [] : placedWall.diagnostics));
const host = placedWall.products.find((p) => p.kind === 'structure')!.structure;
const mountedRoom = host.grid.interiors![0]!;
const plaque = mountedRoom.custom_mounts[0]!;
assert.equal(plaque.mount_on, 'wall');
assert.equal(plaque.facing, 'south');
assert.equal(plaque.at_16[2], 18, 'back of four-unit plaque touches the north wall at z = 16');
assert.deepEqual(plaque.colliders?.[0]?.from, [4.375, 1, 1]);
assert.deepEqual(plaque.colliders?.[0]?.to, [4.625, 1.625, 1.25]);
assert.ok(
  host.playableMeta.colliders.some(
    ({ from, to }) => from[2] === -3.5 && to[2] === -3.25 && to[1] === 1.625,
  ),
);
const floating = compile(
  'embedded',
  'shared/fur',
  'none',
  10,
  wallHost.replace('asset = post;', 'asset = post; at = (4, 2, 4);'),
);
assert.ok(!floating.ok);
assert.match(floating.diagnostics[0]!.message, /plaque/);

const place = (fields: string, module?: string) =>
  compile(
    'embedded',
    'shared/fur',
    'none',
    10,
    wallHost
      .replace('post = asset(prop, "minecraft:oak_planks");', '')
      .replace('mount plaque { asset = post; }', 'place plaque { ' + fields + ' }')
      .replace('../models/prop.ashfox', module ? './decor.ashfox' : '../models/prop.ashfox'),
    module,
  );
for (const fields of ['asset = prop;', 'query = { all = [plaque]; }; against = wall;']) {
  const result = place(fields);
  assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics));
  const product = result.products.find((p) => p.kind === 'structure')!.structure;
  assert.deepEqual(product.grid.interiors![0]!.custom_mounts, [plaque]);
}
for (const fields of [
  '',
  'asset = prop; query = { any = [plaque]; };',
  'query = { allt = [plaque]; };',
  'asset = prop; against = north;',
]) {
  assert.equal(place(fields).ok, false, fields);
}
const noMatch = place('query = { all = [plaqe]; };');
assert.ok(!noMatch.ok);
assert.match(noMatch.diagnostics[0]!.message, /Closest tags: plaque/);

assert.equal(plaque.colliders?.[0]?.material, 'metal');
const decor = `ashfox 1 module decor {
 import "../models/prop.ashfox" as inner;
 export design Sign : asset_ref { source = inner; }
}`;
for (const selector of ['asset = prop.Sign;', 'query = { any = [plaque]; };']) {
  const linked = place(selector, decor);
  assert.ok(linked.ok, JSON.stringify(linked.ok ? [] : linked.diagnostics));
  const compiled = linked.products.find((p) => p.kind === 'structure')!.structure;
  assert.deepEqual(compiled.grid.interiors![0]!.custom_mounts, [
    { ...plaque, asset_alias: 'assets/structures/decor.ashfox#inner' },
  ]);
}
assert.equal(place('asset = prop.inner;', decor).ok, false);
const scatter = (fields: string) =>
  compile(
    'embedded',
    'shared/fur',
    'none',
    10,
    wallHost
      .replace('structure house {', 'structure house { import "../models/cup.ashfox" as cup;')
      .replace(
        'mount plaque { asset = post; }',
        'mount plaque { asset = post; } scatter cups { query = { any = [cup,bottle]; }; ' +
          fields +
          ' }',
      ),
    undefined,
    true,
  );
const stacked = scatter('on = plaque; count = 1;');
assert.ok(stacked.ok, JSON.stringify(stacked.ok ? [] : stacked.diagnostics));
const tower = stacked.products.find((p) => p.kind === 'structure')!.structure;
const wick = tower.hooks!.anchors.find((a) => a.schema === 'std.toggle_light')!;
assert.deepEqual(wick.position, [-0.0625, 2.125, -3.375]);
assert.equal(wick.props.default_on, false);
const glow = tower.playableMeta.lights.find((l) => l.id === wick.props.light_id)!;
assert.deepEqual(glow.position, wick.position);
assert.equal(glow.color, '#ffcc88');
const station = tower.hooks!.anchors.find((a) => a.schema === 'std.station')!;
assert.equal(station.props.station_kind, 'tea');
assert.deepEqual(station.normal, [0, 0, 1]);
const cup = tower.grid.interiors![0]!.custom_mounts[1]!;
assert.deepEqual(cup.at_16, [72, 26, 18]);
assert.equal(cup.facing, plaque.facing);
assert.equal(cup.colliders?.[0]?.material, 'glass');
assert.equal(cup.colliders?.[0]?.from[1], plaque.colliders?.[0]?.to[1]);
for (const fields of [
  'on = plaque; count = 0;',
  'on = plaque; count = 97;',
  'on = plaque; count = 2;',
  'on = missing; count = 1;',
  'count = 1;',
])
  assert.equal(scatter(fields).ok, false, fields);

const furnished = compileDirectoryWorkspace(
  config.configJson,
  [
    {
      path: entry,
      source: lodge
        .replace(
          'std/asset/notice_board" as board',
          'std/asset/furniture/seating" as seating; import "std/asset/furniture/tables" as tables; import "std/asset/furniture/beds" as beds; import "std/asset/furniture/storage" as storage',
        )
        .replace('sign = asset(board, "minecraft:lantern[hanging=true]");', '')
        .replace(
          'chandelier hanging { on = center; asset = sign; drop = 1; }',
          'place bed_1 { asset = beds.SingleBed; at = (3, 1, 9); facing = north; } place crate_1 { asset = storage.Crate; at = (9, 1, 3); facing = north; } place table_1 { asset = tables.DiningTable; at = (8, 1, 8); facing = north; } place bench_1 { asset = seating.OakBench; at = (3, 1, 3); facing = south; }',
        ),
    },
  ],
  loadStdLibsCached(),
);
assert.ok(furnished.ok, JSON.stringify(furnished.ok ? [] : furnished.diagnostics));
const furnishedHall = furnished.products.find((p) => p.kind === 'structure')!.structure;
const seats = furnishedHall.hooks!.anchors.filter((a) => a.schema === 'std.sit');
assert.equal(seats.length, 2);

assert.equal(furnishedHall.grid.interiors![0]!.custom_mounts.length, 4);
assert.ok(seats.every((seat) => seat.props.prop_id === 'bench_1'));
