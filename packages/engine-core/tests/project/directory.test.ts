import assert from 'node:assert/strict';
import {
  SpriteInputError,
  readDirectoryWorkspace,
  isDirectorySource,
  sliceWorkspace,
  compileSpriteDocument,
  parseSpriteSource,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { DEFAULT_WORKSPACE_LIMITS } from '../../src/project/workspace';
import {
  loadShowcaseWorkspaceCached,
  loadSlicedShowcaseWorkspace,
  loadStdLibsCached,
  sliceShowcaseWorkspaceCached,
} from '../support/workspacecache';

const { cfg: configSource, files } = loadShowcaseWorkspaceCached();
const config = readDirectoryWorkspace(configSource);
assert.equal(config.version, 1);
assert.ok(isDirectorySource(config, 'assets/sprites/iron_sword.ashfox'));
assert.ok(!isDirectorySource(config, 'assets/drafts/iron_sword.ashfox'));
assert.ok(!isDirectorySource(config, 'build/iron_sword.ashfox'));
assert.ok(!isDirectorySource(config, 'exports/iron_sword/iron_sword.ashfox'));
// Every showcase asset file under an entry-bearing package must be declared
// exactly once as either a manifest entry or a manifest module (partition:
// entries ∪ modules == on-disk files, entries ∩ modules == ∅).
const entryPackages = config.packages.filter((p) => p.manifest.entries.length > 0);
for (const pkg of entryPackages) {
  const prefix = `${pkg.root}/`;
  const onDisk = files
    .filter((f) => f.path.startsWith(prefix))
    .map((f) => f.path.slice(prefix.length))
    .sort();
  const entryPaths = pkg.manifest.entries.map((e) => e.path);
  const modulePaths = pkg.manifest.modules.map((m) => m.path);
  const entrySet = new Set(entryPaths);
  const overlap = modulePaths.filter((p) => entrySet.has(p));
  assert.deepEqual(overlap, [], `package ${pkg.name} entries and modules must be disjoint`);
  const declared = [...entryPaths, ...modulePaths].sort();
  assert.deepEqual(
    declared,
    onDisk,
    `package ${pkg.name} entries and modules must partition ${pkg.root}`,
  );
}
for (const pkgName of ['models', 'sprites', 'sounds', 'worlds']) {
  assert.ok(
    entryPackages.some((p) => p.name === pkgName),
    `showcase package ${pkgName} must declare entries`,
  );
}
assert.equal(
  entryPackages.reduce((sum, p) => sum + p.manifest.entries.length + p.manifest.modules.length, 0),
  entryPackages.reduce(
    (sum, p) => sum + files.filter((f) => f.path.startsWith(`${p.root}/`)).length,
    0,
  ),
);

const stdLibs = loadStdLibsCached();
assert.ok(stdLibs.size > 0 && files.length > 0);
const sliceTargets = {
  models: ['goblin_raider'],
  sprites: ['iron_sword'],
  structures: ['tavern'],
  vfx: ['flame_cleave'],
  sounds: ['claw_hit'],
};
const { cfg: sliceConfigSource, files: sliceFiles } = loadSlicedShowcaseWorkspace(sliceTargets, {
  keepExports: true,
});
const sliceConfig = readDirectoryWorkspace(sliceConfigSource);
const compiled = sliceShowcaseWorkspaceCached(sliceTargets, { keepExports: true });
assert.ok(compiled.products.length >= 5);
const swordProduct = compiled.products.find((x) => x.entry.entryName === 'iron_sword')!;
assert.equal(swordProduct.kind, 'sprite');

const sharedSource = `ashfox 1
module shared {
  export material red_skin { ramp { mode = auto; base = #c94040; preset = organic; } }
  export material leaf { ramp { mode = auto; base = #509a44; preset = organic; } }
  export material bark { ramp { mode = auto; base = #734b34; preset = wood; } }
  export mask stem {
    width = 16px;
    height = 24px;
    capsule stem_shaft { from = (8px, 22px); to = (11px, 4px); radius = 2.5px; }
  }
}`;

const appleSource = `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    cx = 64px; cy = 72px; rx = 36px; ry = 32px;
    material = shared.red_skin;
    shade { form = round; light = top_left; contrast = 2; specular = 1; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top {
    mask = shared.stem;
    material = shared.bark;
    at = (56px, 24px);
    shade { form = cylinder; light = top_left; contrast = 2; axis = [(8px, 2px), (8px, 22px)]; }
  }
  ellipse shine {
    cx = 46px; cy = 54px; rx = 6px; ry = 4px;
    material = shared.leaf;
    shade { form = round; light = top_left; contrast = 1; }
  }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}`;

const parityConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'sprite-parity',
  packages: [
    {
      name: 'items',
      root: 'assets/sprites',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'apple', path: 'apple.ashfox' }],
        modules: [],
      },
    },
    {
      name: 'shared_modules',
      root: 'assets/module',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [],
        modules: [{ subpath: './shared', path: 'shared.ashfox' }],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: ['assets/drafts/**'],
  build: { directory: 'build' },
  exports: [
    {
      name: 'apple',
      entry: { packageName: 'items', entryName: 'apple' },
      format: 'png',
      directory: 'exports/apple',
    },
  ],
});

const expanded = readDirectoryWorkspace(parityConfig);
const extraEntries = Array.from({ length: DEFAULT_WORKSPACE_LIMITS.maxEntries }, (_, index) => ({
  name: `extra_${index}`,
  path: `extra_${index}.ashfox`,
}));
const fullConfig = readDirectoryWorkspace(
  JSON.stringify({
    ...expanded,
    packages: expanded.packages.map((pkg) =>
      pkg.name === 'items'
        ? {
            ...pkg,
            manifest: { ...pkg.manifest, entries: [...pkg.manifest.entries, ...extraEntries] },
          }
        : pkg,
    ),
  }),
);
assert.equal(fullConfig.packages[0]!.manifest.entries.length, extraEntries.length + 1);
const appleSlice = sliceWorkspace({
  config: fullConfig,
  keepEntryPaths: new Set(['assets/sprites/apple.ashfox']),
  keepModulePaths: new Set(['assets/module/shared.ashfox']),
  dropEmptyPackages: true,
  exports: fullConfig.exports,
});
assert.deepEqual(readDirectoryWorkspace(appleSlice.configJson), expanded);

const parityCompiled = compileDirectoryWorkspace(appleSlice.configJson, [
  { path: 'assets/sprites/apple.ashfox', source: appleSource },
  { path: 'assets/module/shared.ashfox', source: sharedSource },
]);
assert.ok(parityCompiled.ok, JSON.stringify(parityCompiled));
if (parityCompiled.ok && parityCompiled.products[0]!.kind === 'sprite') {
  const standalone = compileSpriteDocument({
    masks: [
      {
        id: 'stem',
        width: 16,
        height: 24,
        shapes: [
          { shape: { kind: 'capsule', x1: 8, y1: 22, x2: 11, y2: 4, radius: 2.5 }, mode: 'add' },
        ],
        mirror: 'none',
      },
    ],
    materials: [
      { id: 'red_skin', ramp: { mode: 'auto', base: '#c94040', preset: 'organic' } },
      { id: 'leaf', ramp: { mode: 'auto', base: '#509a44', preset: 'organic' } },
      { id: 'bark', ramp: { mode: 'auto', base: '#734b34', preset: 'wood' } },
    ],
    item: {
      ...parseSpriteSource(appleSource, 'apple.ashfox').item!,
      layers: [
        {
          id: 'body',
          op: 'shape',
          shape: { kind: 'ellipse', cx: 64, cy: 72, rx: 36, ry: 32 },
          material: 'red_skin',
          shade: { form: 'round', light: 'top_left', contrast: 2, specular: 1 },
          grain: { mode: 'soft', amount: 1, seed: 23 },
        },
        {
          id: 'stem_top',
          op: 'part',
          mask: 'stem',
          material: 'bark',
          at: [56, 24],
          shade: {
            form: 'cylinder',
            light: 'top_left',
            contrast: 2,
            axis: [
              [8, 2],
              [8, 22],
            ],
          },
          grain: { mode: 'none', amount: 0, seed: 0 },
        },
        {
          id: 'shine',
          op: 'shape',
          shape: { kind: 'ellipse', cx: 46, cy: 54, rx: 6, ry: 4 },
          material: 'leaf',
          shade: { form: 'round', light: 'top_left', contrast: 1 },
        },
        { id: 'rim', op: 'outline', mode: 'sel_out', strength: 2, inner_rim: true },
      ],
    },
  });
  assert.ok(standalone.ok);
  if (standalone.ok)
    assert.deepEqual(parityCompiled.products[0]!.sprite.png, standalone.products[0]!.png);
}

const repeat = compileDirectoryWorkspace(sliceConfigSource, [...sliceFiles].reverse(), stdLibs);
assert.ok(repeat.ok);
if (repeat.ok) assert.equal(repeat.buildKey, compiled.buildKey);
assert.equal(compileDirectoryWorkspace(sliceConfigSource, sliceFiles.slice(1), stdLibs).ok, false);
assert.equal(
  compileDirectoryWorkspace(
    sliceConfigSource,
    [...sliceFiles, { path: 'assets/sprites/extra.ashfox', source: sliceFiles[0]!.source }],
    stdLibs,
  ).ok,
  false,
);
const changed = JSON.parse(sliceConfigSource);
changed.ignore = ['assets/sprites/iron_sword.ashfox'];
assert.throws(() => readDirectoryWorkspace(JSON.stringify(changed)), /included/);
changed.ignore = [];
changed.build.directory = '../outside';
assert.throws(() => readDirectoryWorkspace(JSON.stringify(changed)), /directory/);
changed.build.directory = 'dist/exports';
changed.exports.forEach((e: { directory: string }) => {
  e.directory = 'dist/exports';
});
assert.throws(() => readDirectoryWorkspace(JSON.stringify(changed)), /disjoint/);
changed.build.directory = '.ashfoxworkspace';
assert.throws(() => readDirectoryWorkspace(JSON.stringify(changed)), /disjoint/);
changed.build.directory = 'dist/build';
changed.exports = [{ ...changed.exports[0], format: 'png' }];
changed.packs = [];
assert.equal(compileDirectoryWorkspace(JSON.stringify(changed), sliceFiles, stdLibs).ok, false);
assert.throws(
  () => readDirectoryWorkspace(configSource.replace('"version": 1', '"version": 1, "version": 1')),
  /unique keys/,
);
assert.throws(
  () => readDirectoryWorkspace(JSON.stringify({ ...config, version: 2 })),
  (error: unknown) =>
    error instanceof SpriteInputError &&
    error.detail.code === 'workspace.config' &&
    error.detail.pointer === '/version',
);
const sword = sliceFiles.find((f) => f.path === 'assets/sprites/iron_sword.ashfox')!;
const invalid = sliceFiles.map((f) =>
  f === sword
    ? { ...f, source: f.source.replace('"std/sprite/item/weapon"', '"../../outside.ashfox"') }
    : f,
);
assert.equal(compileDirectoryWorkspace(sliceConfigSource, invalid, stdLibs).ok, false);
assert.throws(() => parseSpriteSource('\uFEFF' + sword.source, sword.path), /BOM/);
assert.throws(() => parseSpriteSource(sword.source + '\uD800', sword.path), /surrogate/);
const badUnit = appleSource.replace('seed = 23;', 'seed = 23px;');
assert.throws(() => parseSpriteSource(badUnit, sword.path), /unitless/);
assert.throws(() => parseSpriteSource(JSON.stringify({ id: 'apple' }), 'apple.ashfox'), /ashfox 1/);

const cyclic = sliceFiles.map((f) =>
  f.path === 'assets/module/goblin/goblin_kit.ashfox'
    ? {
        ...f,
        source: f.source.replace(
          'module goblin_kit {',
          'module goblin_kit { import "./goblin_kit.ashfox" as loop;',
        ),
      }
    : f,
);
assert.equal(compileDirectoryWorkspace(sliceConfigSource, cyclic, stdLibs).ok, false);

// Mixed model + sprite + structure + vfx + sound workspace compiles together and fails closed.
assert.ok(compiled.products.some((x) => x.kind === 'model'));
assert.ok(compiled.products.some((x) => x.kind === 'sprite'));
assert.ok(compiled.products.some((x) => x.kind === 'structure'));
assert.ok(compiled.products.some((x) => x.kind === 'vfx'));
assert.ok(compiled.products.some((x) => x.kind === 'sound'));
console.log(
  'directory workspace: Sprite v2 parity, mixed model/sprite, root exclusions and fail-closed contracts ok',
);

const unexported = {
  ...sliceConfig,
  packages: sliceConfig.packages.map((p) =>
    p.name === 'models'
      ? {
          ...p,
          manifest: {
            ...p.manifest,
            entries: [...p.manifest.entries, { name: 'broken', path: 'broken.ashfox' }],
          },
        }
      : p,
  ),
};
assert.equal(
  compileDirectoryWorkspace(
    JSON.stringify(unexported),
    [...sliceFiles, { path: 'assets/models/broken.ashfox', source: 'ashfox 1\nmodel broken {}' }],
    stdLibs,
  ).ok,
  false,
  'Collecting compiled products must still reject an invalid entry with no export.',
);
const orphaned = {
  ...sliceConfig,
  packages: sliceConfig.packages.map((p) =>
    p.name === 'models'
      ? {
          ...p,
          manifest: {
            ...p.manifest,
            modules: [...p.manifest.modules, { subpath: './orphan', path: 'orphan.ashfox' }],
          },
        }
      : p,
  ),
};
assert.equal(
  compileDirectoryWorkspace(
    JSON.stringify(orphaned),
    [...sliceFiles, { path: 'assets/models/orphan.ashfox', source: 'ashfox 1\nmodule orphan {}' }],
    stdLibs,
  ).ok,
  false,
  'Reusing compilation must still reject unreachable declared modules.',
);

// Variant slice with keepExports retains all emitted variant exports and excludes unrelated ones.
const { cfg: variantSliceCfg, files: variantSliceFiles } = loadSlicedShowcaseWorkspace(
  { models: ['bunting_short'] },
  { keepExports: true },
);
const variantSliceConfig = readDirectoryWorkspace(variantSliceCfg);
const variantExportNames = variantSliceConfig.exports.map((e) => e.name).sort();
assert.deepEqual(
  variantExportNames,
  ['bunting_long', 'bunting_short'],
  'variant slice with keepExports must retain all emitted variant exports and exclude unrelated ones',
);
assert.deepEqual(
  variantSliceConfig.exports.map((e) => `${e.entry.packageName}:${e.entry.entryName}`).sort(),
  ['models:bunting_long', 'models:bunting_short'],
);
const { cfg: variantNoExportsCfg } = loadSlicedShowcaseWorkspace({ models: ['bunting_short'] });
assert.deepEqual(readDirectoryWorkspace(variantNoExportsCfg).exports, []);
const variantCompiled = compileDirectoryWorkspace(variantSliceCfg, variantSliceFiles, stdLibs);
assert.equal(variantCompiled.ok, true, 'variant slice with retained exports must compile');
if (variantCompiled.ok) {
  assert.deepEqual(variantCompiled.products.map((p) => p.entry.entryName).sort(), [
    'bunting_long',
    'bunting_short',
  ]);
}
