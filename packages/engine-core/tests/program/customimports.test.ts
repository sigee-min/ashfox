import { selectCustomEntry } from '../../src/compiler/directory/structureCustom';
import assert from 'node:assert/strict';
import { sealModelWorkspace } from '../../src/compiler/directory/modelWorkspace';
import { buildStandaloneWorkspace } from '../../src/project/directory/slice';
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

const compile = (mode: Mode, target: string, missing: Missing = 'none', height = 10) => {
  const embedded = mode !== 'direct';
  const local = target.startsWith('./');
  const packages = fixturePackages(mode, local, missing);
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
    { path: 'assets/models/prop.ashfox', source: prop(target) },
    { path: 'assets/module/rigs/kit.ashfox', source: rig },
    {
      path: local ? 'assets/models/kit.ashfox' : 'assets/module/shared/kit.ashfox',
      source: kit(height),
    },
    ...(embedded ? [{ path: 'assets/structures/house.ashfox', source: house }] : []),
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
