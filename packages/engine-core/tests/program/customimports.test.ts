import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { buildStandaloneWorkspace, selectCustomEntry } from '../../src/project/directory/slice';
import { compileDirectoryWorkspace } from '../support/camera';
import { testStructureCatalog } from '../support/look';
import { loadStdLibsCached } from '../support/showcasecache';

const prop = (specifier: string) =>
  `ashfox 1\nmodel prop { import "${specifier}" as kit; import "rigs/fur" as riglib; settings { density = 16; forward = north; profile = prop; } skeleton = riglib.UnitSkel; surface paint : kit.BoxSkin { material = opaque; texture t { density = 1; atlas = (64px, 64px); background = bg; background_alpha = 255; palette { bg = #ffffff; fillc = (#557788, #88aabb, #aaccee); } chart shaft { layout = box; fill = fillc; } } } use p : kit.Pillar { skeleton = riglib.UnitRig; skin = paint; } }`;
const rig =
  'ashfox 1\nmodule kit { export resource UnitRig : rig_contract { handedness = right; joint root { role = root; channels = rotation; } } export skeleton UnitSkel : UnitRig { bind root { parent_origin = (0u, 0u, 0u); } } }';
const kit = (height: number) =>
  `ashfox 1\nmodule kit { import "rigs/fur" as riglib; export resource BoxSkin : surface_contract { chart shaft { layout = box; coverage = opaque; } material = opaque; } export component Pillar { requires rig skeleton : riglib.UnitRig; requires surface skin : BoxSkin; bind bone root to skeleton.root; geometry { bone root { cube shaft { at = (-2u, 0u, -2u); size = (4u, ${height}u, 4u); surface = skin.shaft; } } } } }`;
const house =
  'ashfox 1\nstructure house { import "../models/prop.ashfox" as prop; size = (5b, 5b, 5b); palette { post = asset(prop, oak_planks); } set { at = (2b, 1b, 2b); block = post; facing = north; } }';

type Mode = 'direct' | 'embedded' | 'both';
type Missing = 'none' | 'shared' | 'rigs';

const mkPkg = (
  name: string,
  root: string,
  entries: { name: string; path: string }[],
  modules: { subpath: string; path: string }[],
  dependencies: { name: string }[] = [],
) => ({
  name,
  root,
  manifest: { format: 'ashfox-package', version: 1, entries, modules, dependencies },
});

const compile = (
  mode: Mode,
  target: string,
  missing: Missing = 'none',
  height = 10,
  mounted?: string,
  module?: string,
  scatter = false,
) => {
  const embedded = mode !== 'direct',
    local = target.startsWith('./'),
    mod = { subpath: './fur', path: 'kit.ashfox' };
  const packages = [
    mkPkg(
      'props',
      'assets/models',
      mode === 'embedded' ? [] : [{ name: 'prop', path: 'prop.ashfox' }],
      [
        ...(mode === 'embedded' ? [{ subpath: './prop', path: 'prop.ashfox' }] : []),
        ...(local ? [mod] : []),
        ...(scatter ? [{ subpath: './cup', path: 'cup.ashfox' }] : []),
      ],
      [{ name: 'rigs' }, ...(!local && missing !== 'shared' ? [{ name: 'shared' }] : [])],
    ),
    ...(embedded
      ? [
          mkPkg(
            'buildings',
            'assets/structures',
            [{ name: 'house', path: 'house.ashfox' }],
            module ? [{ subpath: './decor', path: 'decor.ashfox' }] : [],
          ),
        ]
      : []),
    ...(!local
      ? [
          mkPkg(
            'shared',
            'assets/module/shared',
            [],
            [mod],
            missing === 'rigs' ? [] : [{ name: 'rigs' }],
          ),
        ]
      : []),
    mkPkg('rigs', 'assets/module/rigs', [], [mod]),
  ];
  return compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'test',
      packages,
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
    [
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
    ],
  );
};

// 1. Direct vs embedded custom model resolution & undeclared dependency diagnostics
const compare = (target: string, height: number) => {
  const direct = compile('direct', target, 'none', height),
    embedded = compile('embedded', target, 'none', height);
  assert.ok(direct.ok && embedded.ok);
  const model = direct.products.find((p) => p.kind === 'model')!,
    structure = embedded.products.find((p) => p.kind === 'structure')!;
  const [placed] = Object.values(structure.structure.customModels);
  assert.deepEqual(placed!.scene, model.model.scene);
  return placed!.scene;
};
assert.notDeepEqual(compare('shared/fur', 10), compare('shared/fur', 12));
compare('./kit.ashfox', 10);
const both = compile('both', 'shared/fur');
assert.ok(both.ok && both.products.length === 2);
for (const mode of ['direct', 'embedded'] as const) {
  for (const missing of ['shared', 'rigs'] as const) {
    const r = compile(mode, 'shared/fur', missing);
    assert.ok(
      !r.ok &&
        r.diagnostics[0]?.code === 'workspace.import.undeclared_dependency' &&
        r.diagnostics[0].file ===
          (missing === 'shared' ? 'assets/models/prop.ashfox' : 'assets/module/shared/kit.ashfox'),
    );
  }
}

// 2. Design-supplied palette key preserves custom asset + selectCustomEntry O(n) scaling
const model = both.products.find((p) => p.kind === 'model')!;
const rules = 'ashfox 1 module rules { export design Tree { material: string = "post"; } }';
const compilePost = (src: string) =>
  compileStructureUnits(
    testStructureCatalog,
    'house.ashfox',
    new Map([
      ['house.ashfox', parseStructureSource(src, 'house.ashfox')],
      ['./rules', parseStructureSource(rules, './rules')],
    ]),
    { 'house.ashfox#prop': model.model },
    (_o, s) => s,
  ).grid;
const directGrid = compilePost(house);
assert.equal(directGrid.customPlacements.length, 1);
assert.deepEqual(
  compilePost(
    house
      .replace('structure house {', 'structure house { import "./rules" as rules;')
      .replace('block = post', 'block = rules.Tree.material'),
  ),
  directGrid,
);

for (const count of [64, 128]) {
  const paths = Array.from({ length: count }, (_, i) => `prop${i}.ashfox`);
  const [base] = buildStandaloneWorkspace({ entries: [], filePaths: paths }).packages;
  let visits = 0;
  const modules = paths.map((p, i) => ({
    subpath: `./p${i}`,
    get path() {
      visits++;
      return p;
    },
  }));
  const pkgs = [{ ...base!, manifest: { ...base!.manifest, modules } }];
  for (const p of paths) {
    const m = selectCustomEntry(pkgs, p, 'prop', [p]).packages[0]!.manifest;
    assert.deepEqual([m.entries, m.modules], [[{ name: 'prop', path: p }], []]);
  }
  assert.ok(visits <= 4 * count);
  assert.deepEqual(
    selectCustomEntry(pkgs, paths[0]!, 'prop', paths.slice(0, 4).reverse()).packages[0]!.manifest
      .modules,
    modules.slice(1, 4),
  );
}

// 3. Std asset mount & duplicate record isolation
const entry = 'assets/structures/lodge.ashfox';
const lodge =
  'ashfox 1 structure lodge { import "std/asset/notice_board" as board; size = (15b, 8b, 15b); palette { oak = oak_planks; } floor ground { at = 0b; height = 6b; room hall { from = (1b, 1b); size = (13b, 13b); kind = hall; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; organic = 0; } architecture { floor_pattern = plank; baseboard = none; wainscot = none; ceiling = flat; } place hanging { asset = board; } } } } }';
const interior = compileDirectoryWorkspace(
  buildStandaloneWorkspace({ entries: [{ name: 'lodge', path: entry }], filePaths: [entry] })
    .configJson,
  [{ path: entry, source: lodge }],
  loadStdLibsCached(),
);
assert.ok(
  interior.ok && interior.products.length === 1 && interior.products[0]!.kind === 'structure',
);
const mounted = interior.products[0]!.structure;
assert.ok(
  mounted.customModels[`${entry}#board`] &&
    mounted.bakedMesh.instances.some((i) => i.assetKey === `${entry}#board`) &&
    mounted.grid.interiors![0]!.custom_mounts.length === 1,
);

const recordFiles = ['one', 'two'].map((n) => ({
  path: `assets/module/${n}.ashfox`,
  source: `ashfox 1 module ${n} { export design Finish { floor: string = "oak"; } export design Brook : ambience_preset { layers = []; } }`,
}));
const cabin = {
  path: 'assets/structures/cabin.ashfox',
  source:
    'ashfox 1 structure cabin { import "../module/two.ashfox" as two; size=(5b,4b,5b); palette { oak = oak_planks; } box { from=(0b,0b,0b); to=(4b,0b,4b); block=two.Finish.floor; } }',
};
const recordCfg = buildStandaloneWorkspace({
  entries: [
    { name: 'lodge', path: entry },
    { name: 'cabin', path: cabin.path },
  ],
  filePaths: [entry, cabin.path, ...recordFiles.map((f) => f.path)],
}).configJson;
const checkRecords = (aliases: string[]) =>
  compileDirectoryWorkspace(
    recordCfg,
    [
      {
        path: entry,
        source: lodge
          .replace('floor = oak;', 'floor = one.Finish.floor;')
          .replace(
            'structure lodge {',
            `structure lodge { ${aliases.map((n) => `import "../module/${n}.ashfox" as ${n};`).join(' ')}`,
          ),
      },
      cabin,
      ...recordFiles,
    ],
    loadStdLibsCached(),
  );
const dupRec = checkRecords(['one', 'two']);
assert.ok(
  !dupRec.ok &&
    dupRec.diagnostics[0]?.code === 'record.duplicate' &&
    /one\.ashfox.*two\.ashfox/.test(dupRec.diagnostics[0].message),
);
assert.equal(checkRecords(['one']).ok, true);

// 4. Wall mount traits, asset_ref selectors, surface scatter & hooks
const wallHost = house
  .replace('post = asset(prop, oak_planks);', '')
  .replace('size = (5b, 5b, 5b);', 'size = (9b, 7b, 9b);')
  .replace('palette {', 'palette { oak = oak_planks;')
  .replace(
    'set { at = (2b, 1b, 2b); block = post; facing = north; }',
    'floor f { at = 0b; height = 6b; room r { from = (0b, 0b); size = (9b, 9b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { place plaque { asset = prop; } } } }',
  );
const placedWall = compile('embedded', 'shared/fur', 'none', 10, wallHost);
assert.ok(placedWall.ok);
const host = placedWall.products.find((p) => p.kind === 'structure')!.structure;
const plaque = host.grid.interiors![0]!.custom_mounts[0]!;
assert.deepEqual(
  [
    plaque.mount_on,
    plaque.facing,
    plaque.at_16[2],
    plaque.colliders?.[0]?.from,
    plaque.colliders?.[0]?.to,
    plaque.colliders?.[0]?.material,
  ],
  ['wall', 'south', 18, [4.375, 1, 1], [4.625, 1.625, 1.25], 'metal'],
);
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
  wallHost.replace('asset = prop;', 'asset = prop; at = (4, 2, 4);'),
);
assert.ok(!floating.ok && /plaque/.test(floating.diagnostics[0]!.message));

const place = (fields: string, mod?: string) =>
  compile(
    'embedded',
    'shared/fur',
    'none',
    10,
    wallHost
      .replace('place plaque { asset = prop; }', `place plaque { ${fields} }`)
      .replace('../models/prop.ashfox', mod ? './decor.ashfox' : '../models/prop.ashfox'),
    mod,
  );
for (const fields of ['asset = prop;', 'query = { all = [plaque]; }; against = wall;']) {
  const r = place(fields);
  assert.ok(r.ok);
  assert.deepEqual(
    r.products.find((p) => p.kind === 'structure')!.structure.grid.interiors![0]!.custom_mounts,
    [plaque],
  );
}
for (const fields of [
  '',
  'asset = prop; query = { any = [plaque]; };',
  'query = { allt = [plaque]; };',
  'asset = prop; against = north;',
  'asset = prop; rotate = 45;',
  'asset = post;',
])
  assert.equal(place(fields).ok, false, fields);
const noMatch = place('query = { all = [plaqe]; };');
assert.ok(!noMatch.ok && /Closest tags: plaque/.test(noMatch.diagnostics[0]!.message));

const decor =
  'ashfox 1 module decor { import "../models/prop.ashfox" as inner; export design Sign : asset_ref { source = inner; } }';
for (const sel of ['asset = prop.Sign;', 'query = { any = [plaque]; };']) {
  const linked = place(sel, decor);
  assert.ok(linked.ok);
  assert.deepEqual(
    linked.products.find((p) => p.kind === 'structure')!.structure.grid.interiors![0]!
      .custom_mounts,
    [{ ...plaque, asset_alias: 'assets/structures/decor.ashfox#inner' }],
  );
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
        'place plaque { asset = prop; }',
        `place plaque { asset = prop; } scatter cups { query = { any = [cup,bottle]; }; ${fields} }`,
      ),
    undefined,
    true,
  );
const stacked = scatter('on = plaque; count = 1;');
assert.ok(stacked.ok);
const tower = stacked.products.find((p) => p.kind === 'structure')!.structure;
const wick = tower.hooks!.anchors.find((a) => a.schema === 'std.toggle_light')!,
  glow = tower.playableMeta.lights.find((l) => l.id === wick.props.light_id)!,
  station = tower.hooks!.anchors.find((a) => a.schema === 'std.station')!,
  cup = tower.grid.interiors![0]!.custom_mounts[1]!;
assert.deepEqual(
  [
    wick.position,
    wick.props.default_on,
    glow.position,
    glow.color,
    station.props.station_kind,
    station.normal,
    cup.at_16,
    cup.facing,
    cup.colliders?.[0]?.material,
    cup.colliders?.[0]?.from[1],
  ],
  [
    [-0.0625, 2.125, -3.375],
    false,
    wick.position,
    '#ffcc88',
    'tea',
    [0, 0, 1],
    [72, 26, 18],
    plaque.facing,
    'glass',
    plaque.colliders?.[0]?.to[1],
  ],
);
for (const fields of [
  'on = plaque; count = 0;',
  'on = plaque; count = 97;',
  'on = plaque; count = 2;',
  'on = missing; count = 1;',
  'count = 1;',
])
  assert.equal(scatter(fields).ok, false, fields);
