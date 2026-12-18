import assert from 'node:assert/strict';
import { parseSoundUnit } from '@ashfox/audio-core';
import {
  SpriteInputError,
  readDirectoryWorkspace,
  isDirectorySource,
  sliceWorkspace,
  compileSpriteDocument,
  parseSpriteSource,
} from '../../src';
import { collectStructureGraph, compileWorkspaceSprite } from '../../src/compiler/directory/models';
import {
  createDirectoryWorkspaceCache,
  inspectCachedSource,
  readTopKind,
  readUnit,
} from '../../src/compiler/directory/workspace';
import { createRecordScope, type RecordModuleCache } from '../../src/project/stdlib/records';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { programTopKind } from '../../src/project/program/syntax/lex';
import { exportDirectoryWorkspace } from '../../src/export/directory';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryWorkspace } from '../support/camera';
import { makeDirectoryConfig } from './harness';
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
assert.ok(isDirectorySource(config, 'assets/sprites/wayfinder_dial.ashfox'));
assert.ok(!isDirectorySource(config, 'assets/drafts/wayfinder_dial.ashfox'));
assert.ok(!isDirectorySource(config, 'build/wayfinder_dial.ashfox'));
assert.ok(!isDirectorySource(config, 'exports/wayfinder_dial/wayfinder_dial.ashfox'));
// Every showcase asset file under an entry-bearing package must be declared
// exactly once as either a manifest entry or a manifest module (partition:
// entries ∪ modules == on-disk files, entries ∩ modules == ∅).
const entryPackages = config.packages.filter((p) => p.manifest.entries.length > 0);
for (const pkg of config.packages) {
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
for (const pkgName of ['models', 'sprites', 'sounds', 'worlds', 'structures', 'vfx']) {
  assert.ok(
    entryPackages.some((p) => p.name === pkgName),
    `showcase package ${pkgName} must declare entries`,
  );
}
const names = config.packages.flatMap((pkg) => pkg.manifest.entries.map((entry) => entry.name));
assert.equal(names.length, 35);
assert.equal(new Set(names).size, names.length);
assert.deepEqual(config.exports.map((output) => output.name).sort(), [...names].sort());
assert.equal(
  config.packages.reduce(
    (sum, p) => sum + p.manifest.entries.length + p.manifest.modules.length,
    0,
  ),
  files.length,
);

const stdLibs = loadStdLibsCached();
assert.ok(stdLibs.size > 0 && files.length > 0);
const sliceTargets = {
  models: ['climbing_gecko'],
  sprites: ['wayfinder_dial'],
  structures: ['cliff_archive'],
  vfx: ['spore_bloom'],
  sounds: ['glass_chime'],
};
const { cfg: sliceConfigSource, files: sliceFiles } = loadSlicedShowcaseWorkspace(sliceTargets, {
  keepExports: true,
});
const sliceConfig = readDirectoryWorkspace(sliceConfigSource);
const compiled = sliceShowcaseWorkspaceCached(sliceTargets, { keepExports: true });
assert.ok(compiled.products.length >= 5);
const dialProduct = compiled.products.find((x) => x.entry.entryName === 'wayfinder_dial')!;
assert.equal(dialProduct.kind, 'sprite');

const sharedSource = `ashfox 1
module shared {
  export resource red_skin : material { ramp { mode = auto; base = #c94040; preset = organic; } }
  export resource leaf : material { ramp { mode = auto; base = #509a44; preset = organic; } }
  export resource bark : material { ramp { mode = auto; base = #734b34; preset = wood; } }
  export resource stem : mask {
    size = (16px, 24px);
    capsule stem_shaft { from = (8px, 22px); to = (11px, 4px); radius = 2.5px; }
  }
}`;

const appleSource = `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    at = (64px, 72px); rx = 36px; ry = 32px;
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
    at = (46px, 54px); rx = 6px; ry = 4px;
    material = shared.leaf;
    shade { form = round; light = top_left; contrast = 1; }
  }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}`;

const parityConfig = JSON.stringify({
  ...JSON.parse(
    makeDirectoryConfig({
      name: 'sprite-parity',
      packageName: 'items',
      root: 'assets/sprites',
      entries: [{ name: 'apple', path: 'apple.ashfox' }],
      buildDir: 'build',
      extra: {
        ignore: ['assets/drafts/**'],
        exports: [
          {
            name: 'apple',
            entry: { packageName: 'items', entryName: 'apple' },
            format: 'png',
            directory: 'exports/apple',
          },
        ],
      },
    }),
  ),
  packages: [
    ...JSON.parse(
      makeDirectoryConfig({
        name: 'sprite-parity',
        packageName: 'items',
        root: 'assets/sprites',
        entries: [{ name: 'apple', path: 'apple.ashfox' }],
      }),
    ).packages,
    ...JSON.parse(
      makeDirectoryConfig({
        name: 'sprite-parity',
        packageName: 'shared_modules',
        root: 'assets/module',
        entries: [],
        modules: [{ subpath: './shared', path: 'shared.ashfox' }],
      }),
    ).packages,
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
        size: [16, 24],
        shapes: [
          {
            shape: { kind: 'capsule', from: [8, 22], to: [11, 4], radius: 2.5 },
            mode: 'add',
          },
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
          shape: { kind: 'ellipse', at: [64, 72], rx: 36, ry: 32 },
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
          shape: { kind: 'ellipse', at: [46, 54], rx: 6, ry: 4 },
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
changed.ignore = ['assets/sprites/wayfinder_dial.ashfox'];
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
const dial = sliceFiles.find((f) => f.path === 'assets/sprites/wayfinder_dial.ashfox')!;
const invalid = sliceFiles.map((f) =>
  f === dial
    ? {
        ...f,
        source: f.source.replace(
          'sprite wayfinder_dial {',
          'sprite wayfinder_dial { import "../../outside.ashfox" as external;',
        ),
      }
    : f,
);
assert.equal(compileDirectoryWorkspace(sliceConfigSource, invalid, stdLibs).ok, false);
assert.throws(() => parseSpriteSource('\uFEFF' + dial.source, dial.path), /BOM/);
assert.throws(() => parseSpriteSource(dial.source + '\uD800', dial.path), /surrogate/);
const badUnit = appleSource.replace('seed = 23;', 'seed = 23px;');
assert.throws(() => parseSpriteSource(badUnit, dial.path), /unitless/);
assert.throws(() => parseSpriteSource(JSON.stringify({ id: 'apple' }), 'apple.ashfox'), /ashfox 1/);

const cyclic = sliceFiles.map((f) =>
  f.path === 'assets/module/quay/quay.ashfox'
    ? {
        ...f,
        source: f.source.replace('module quay {', 'module quay { import "./quay.ashfox" as loop;'),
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

const withModelManifest = (
  patch: (m: (typeof sliceConfig.packages)[number]['manifest']) => Record<string, unknown>,
) => ({
  ...sliceConfig,
  packages: sliceConfig.packages.map((p) =>
    p.name === 'models' ? { ...p, manifest: { ...p.manifest, ...patch(p.manifest) } } : p,
  ),
});
assert.equal(
  compileDirectoryWorkspace(
    JSON.stringify(
      withModelManifest((m) => ({
        entries: [...m.entries, { name: 'broken', path: 'broken.ashfox' }],
      })),
    ),
    [...sliceFiles, { path: 'assets/models/broken.ashfox', source: 'ashfox 1\nmodel broken {}' }],
    stdLibs,
  ).ok,
  false,
);
assert.equal(
  compileDirectoryWorkspace(
    JSON.stringify(
      withModelManifest((m) => ({
        modules: [...m.modules, { subpath: './orphan', path: 'orphan.ashfox' }],
      })),
    ),
    [...sliceFiles, { path: 'assets/models/orphan.ashfox', source: 'ashfox 1\nmodule orphan {}' }],
    stdLibs,
  ).ok,
  false,
);

// Variant slice with keepExports retains all emitted variant exports and excludes unrelated ones.
const probeSource = `ashfox 1
model planter_probe {
  import "std/model/prop/village" as pot;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = pot.VillagePropSkeleton;
  surface paint: pot.PlanterSurface {
    material = opaque;
    texture t {
      density = 1; atlas = (128px, 128px); background = bg; background_alpha = 255;
      palette { bg = #111111; clay = (#733433, #9f5048, #cc8051); }
      chart basin { layout = box; fill = clay; }
      chart soil { layout = box; fill = clay; }
      chart sprig { layout = box; fill = clay; }
      chart bloom { layout = box; fill = clay; }
    }
  }
  use container : pot.Planter { w = span; d = 10u; h = 6u; skeleton = pot.VillagePropRig; skin = paint; }
  variant long { span = 22u; }
  variant short { span = 12u; }
}`;
const probeWorkspace = {
  cfg: JSON.stringify({
    ...sliceConfig,
    packages: [
      ...sliceConfig.packages,
      {
        name: 'probes',
        root: 'assets/models/probes',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'planter_probe', path: 'probe.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    exports: [
      ...sliceConfig.exports,
      ...['planter_probe_long', 'planter_probe_short'].map((name) => ({
        name,
        format: 'glb',
        entry: { packageName: 'probes', entryName: name },
        directory: 'dist/probes/' + name,
      })),
    ],
  }),
  files: [...sliceFiles, { path: 'assets/models/probes/probe.ashfox', source: probeSource }],
};
const { cfg: variantSliceCfg, files: variantSliceFiles } = loadSlicedShowcaseWorkspace(
  { probes: ['planter_probe_short'] },
  { keepExports: true },
  probeWorkspace,
);
const variantSliceConfig = readDirectoryWorkspace(variantSliceCfg);
const variantExportNames = variantSliceConfig.exports.map((e) => e.name).sort();
assert.deepEqual(
  variantExportNames,
  ['planter_probe_long', 'planter_probe_short'],
  'variant slice with keepExports must retain all emitted variant exports and exclude unrelated ones',
);
assert.deepEqual(
  variantSliceConfig.exports.map((e) => `${e.entry.packageName}:${e.entry.entryName}`).sort(),
  ['probes:planter_probe_long', 'probes:planter_probe_short'],
);
const { cfg: variantNoExportsCfg } = loadSlicedShowcaseWorkspace(
  { probes: ['planter_probe_short'] },
  {},
  probeWorkspace,
);
assert.deepEqual(readDirectoryWorkspace(variantNoExportsCfg).exports, []);
const variantCompiled = compileDirectoryWorkspace(variantSliceCfg, variantSliceFiles, stdLibs);
assert.equal(
  variantCompiled.ok,
  true,
  variantCompiled.ok ? '' : JSON.stringify(variantCompiled.diagnostics),
);
if (variantCompiled.ok) {
  assert.deepEqual(variantCompiled.products.map((p) => p.entry.entryName).sort(), [
    'planter_probe_long',
    'planter_probe_short',
  ]);
}

const twins = ['east', 'west'];
const probe = variantSliceConfig.packages.find((pkg) => pkg.name === 'probes')!;
const packages = twins.map((name) => ({
  ...probe,
  name,
  root: 'assets/models/' + name,
}));
const twinFiles = packages.map(({ root }, i) => ({
  path: root + '/probe.ashfox',
  source: probeSource.replace('#111111', '#11111' + i),
}));
const ids = twins.flatMap((pkg) => variantExportNames.map((name) => pkg + ':' + name));
const twinExports = ids.map((id) => {
  const [packageName, entryName] = id.split(':');
  const name = id.replace(':', '_');
  return { name, format: 'glb', entry: { packageName, entryName }, directory: 'dist/' + name };
});
const twinResult = compileDirectoryWorkspace(
  JSON.stringify({ ...JSON.parse(variantSliceCfg), packages, exports: twinExports }),
  twinFiles,
  stdLibs,
);
assert.ok(twinResult.ok, twinResult.ok ? '' : JSON.stringify(twinResult.diagnostics));
assert.deepEqual(
  twinResult.products.map((p) => {
    assert.equal(p.kind, 'model');
    const { packageName } = p.entry;
    assert.equal(p.sourcePath, `assets/models/${packageName}/probe.ashfox`);
    return p.assetProfile.id;
  }),
  ids,
);

const missingDepSrc =
  'ashfox 1\nstructure broken_hut {\n  import "./missing_part.ashfox" as missing_part;\n  size = (5b, 5b, 5b);\n  palette { stone = stone_bricks; }\n  box { from = (0b, 0b, 0b); to = (1b, 1b, 1b); block = stone; }\n}';
const missingDepResult = compileDirectoryWorkspace(
  JSON.stringify({
    ...JSON.parse(variantSliceCfg),
    packages: [
      {
        ...probe,
        name: 'structures',
        root: 'assets/structures',
        manifest: {
          ...probe.manifest,
          entries: [{ name: 'broken_hut', path: 'broken_hut.ashfox' }],
        },
      },
    ],
    exports: [],
  }),
  [{ path: 'assets/structures/broken_hut.ashfox', source: missingDepSrc }],
  stdLibs,
);
assert.equal(missingDepResult.ok, false);
if (!missingDepResult.ok) {
  const diag = missingDepResult.diagnostics[0]!;
  assert.equal(diag.code, 'structure.import', JSON.stringify(diag));
  assert.equal(diag.file, 'assets/structures/broken_hut.ashfox');
  assert.match(
    diag.message,
    /import: expected existing module file; got Missing or ignored source: assets\/structures\/missing_part\.ashfox/,
  );
  assert.equal(diag.location?.line, 3);
  assert.ok(diag.location?.span);
}

{
  const geckoPath = 'shop.ashfox';
  const geckoSource = sliceFiles.find(
    (f) => f.path === 'assets/models/climbing_gecko.ashfox',
  )!.source;
  const editedGeckoSource = geckoSource.replace('model climbing_gecko', 'model gecko_two');
  assert.notEqual(editedGeckoSource, geckoSource);

  // (a) model climbing_gecko -> model gecko_two after inspectCachedSource on the same cache and path
  const modelCache = createDirectoryWorkspaceCache();
  assert.equal(inspectCachedSource(geckoSource, geckoPath, modelCache).id, 'climbing_gecko');
  const firstUnit = readUnit(modelCache.assetUnits, parseAssetSource, geckoSource, geckoPath);
  const unchangedUnit = readUnit(modelCache.assetUnits, parseAssetSource, geckoSource, geckoPath);
  assert.strictEqual(unchangedUnit, firstUnit);
  const editedUnit = readUnit(
    modelCache.assetUnits,
    parseAssetSource,
    editedGeckoSource,
    geckoPath,
  );
  const freshEditedUnit = parseAssetSource(editedGeckoSource, geckoPath);
  assert.equal(editedUnit.unit?.id, freshEditedUnit.unit?.id);
  assert.equal(editedUnit.unit?.id, 'gecko_two');
  assert.deepEqual(editedUnit, freshEditedUnit);

  // An unverified entry without source provenance must never authorize reuse.
  const unverifiedUnits = new Map([[geckoPath, parseAssetSource(geckoSource, geckoPath)]]);
  const verifiedEdited = readUnit(unverifiedUnits, parseAssetSource, editedGeckoSource, geckoPath);
  assert.equal(verifiedEdited.unit?.id, 'gecko_two');
  assert.deepEqual(verifiedEdited, freshEditedUnit);

  // Pre-parsed sound units carry source provenance across shallow spreads and invalidate on edit.
  const soundA = 'ashfox 1 module tone_a { params { level = 0.5; } }';
  const soundB = 'ashfox 1 module tone_b { params { level = 0.5; } }';
  const spreadSound = { ...parseSoundUnit(soundA, 'tone.ashfox') };
  const soundUnits = new Map([['tone.ashfox', spreadSound]]);
  assert.strictEqual(readUnit(soundUnits, parseSoundUnit, soundA, 'tone.ashfox'), spreadSound);
  assert.equal(readUnit(soundUnits, parseSoundUnit, soundB, 'tone.ashfox').id, 'tone_b');

  // (b) sprite -> model inspection -> repeat sprite lookup on the same cache and path
  const kindCache = createDirectoryWorkspaceCache();
  const spriteHeader = 'ashfox 1\nsprite shop_icon {\n}\n';
  assert.equal(
    readTopKind(geckoPath, spriteHeader, kindCache.topKinds),
    programTopKind(spriteHeader),
  );
  assert.equal(inspectCachedSource(geckoSource, geckoPath, kindCache).kind, 'model');
  assert.equal(
    readTopKind(geckoPath, spriteHeader, kindCache.topKinds),
    programTopKind(spriteHeader),
  );
  assert.equal(readTopKind(geckoPath, spriteHeader, kindCache.topKinds), 'sprite');

  // Directory compilation with and without caching produces identical build identity and products.
  const cachedCompile = exportDirectoryWorkspace(
    sliceConfigSource,
    sliceFiles,
    evaluateStructureQuality,
    true,
    stdLibs,
  );
  const uncachedCompile = exportDirectoryWorkspace(
    sliceConfigSource,
    sliceFiles,
    evaluateStructureQuality,
    false,
    stdLibs,
  );
  assert.equal(cachedCompile.ok, true);
  assert.equal(uncachedCompile.ok, true);
  if (cachedCompile.ok && uncachedCompile.ok) {
    assert.equal(cachedCompile.sourceHash, uncachedCompile.sourceHash);
    assert.equal(cachedCompile.buildKey, uncachedCompile.buildKey);
    assert.deepEqual(
      cachedCompile.products.map((p) => `${p.kind}:${p.entry.packageName}:${p.entry.entryName}`),
      uncachedCompile.products.map((p) => `${p.kind}:${p.entry.packageName}:${p.entry.entryName}`),
    );
  }
}

{
  // Derived caches: spriteProducts, spriteLookups, recordModules, customModels.
  const seedPath = 'seed_pouch.ashfox';
  const seedSource = files.find((f) => f.path === 'assets/sprites/seed_pouch.ashfox')!.source;
  const spriteCache = createDirectoryWorkspaceCache();
  const seedFiles = new Map([[seedPath, { path: seedPath, source: seedSource }]]);
  let seenCanvas: unknown;
  const seedOrig = compileWorkspaceSprite(seedFiles, seedPath, spriteCache, undefined, (c) => {
    seenCanvas = c;
  });
  assert.equal(seedOrig.result.ok, true);
  let reusedCanvas: unknown;
  const seedRepeat = compileWorkspaceSprite(seedFiles, seedPath, spriteCache, undefined, (c) => {
    reusedCanvas = c;
  });
  assert.strictEqual(seedRepeat.result, seedOrig.result);
  assert.deepEqual(reusedCanvas, seenCanvas);

  // Probe 1: syntax error on reused cache matches fresh compile.
  const brokenSeed = new Map([[seedPath, { path: seedPath, source: 'ashfox 1 sprite broken {' }]]);
  const brokenReused = compileWorkspaceSprite(brokenSeed, seedPath, spriteCache);
  const brokenFresh = compileWorkspaceSprite(brokenSeed, seedPath, createDirectoryWorkspaceCache());
  assert.equal(brokenReused.result.ok, false);
  assert.deepEqual(brokenReused, brokenFresh);
  if (!brokenReused.result.ok) {
    assert.equal(brokenReused.result.diagnostics[0]?.code, 'sprite.syntax');
  }

  // Probe 2: clearing only spriteProducts + editing colour must invalidate spriteLookups.
  const spriteSnapshot = (compiled: ReturnType<typeof compileWorkspaceSprite>) =>
    compiled.result.ok
      ? {
          ok: true as const,
          paths: compiled.paths,
          json: JSON.stringify(compiled.result.products),
          rasters: compiled.result.products.map((p) => p.raster.rgba.copy()),
        }
      : { ok: false as const, paths: compiled.paths, diagnostics: compiled.result.diagnostics };

  spriteCache.spriteProducts.clear();
  const greenSeed = new Map([
    [seedPath, { path: seedPath, source: seedSource.replace('#783f2d', '#00ff00') }],
  ]);
  const greenReused = compileWorkspaceSprite(greenSeed, seedPath, spriteCache);
  const greenFresh = compileWorkspaceSprite(greenSeed, seedPath, createDirectoryWorkspaceCache());
  assert.equal(greenReused.result.ok, true);
  assert.deepEqual(spriteSnapshot(greenReused), spriteSnapshot(greenFresh));
  assert.notDeepEqual(spriteSnapshot(greenReused), spriteSnapshot(seedOrig));

  // Imported sprite material module edited or removed with unchanged entry text.
  const matPath = 'palette.ashfox';
  const entryPath = 'icon.ashfox';
  const entrySource = seedSource
    .replace('sprite seed_pouch {', 'sprite icon {\n  import "./palette.ashfox" as pal;')
    .replace(
      '  export resource tint_a : material { ramp { mode = auto; base = #783f2d; preset = wood; } }\n',
      '',
    )
    .replace('material = tint_a;', 'material = pal.tint_a;');
  const matSource = (hex: string) =>
    `ashfox 1\nmodule palette {\n  export resource tint_a : material { ramp { mode = auto; base = ${hex}; preset = wood; } }\n}\n`;
  const modCache = createDirectoryWorkspaceCache();
  const modFilesA = new Map([
    [entryPath, { path: entryPath, source: entrySource }],
    [matPath, { path: matPath, source: matSource('#783f2d') }],
  ]);
  const modA = compileWorkspaceSprite(modFilesA, entryPath, modCache);
  assert.equal(modA.result.ok, true);
  assert.strictEqual(compileWorkspaceSprite(modFilesA, entryPath, modCache).result, modA.result);

  const modFilesB = new Map([
    [entryPath, { path: entryPath, source: entrySource }],
    [matPath, { path: matPath, source: matSource('#00ff00') }],
  ]);
  const modBReused = compileWorkspaceSprite(modFilesB, entryPath, modCache);
  const modBFresh = compileWorkspaceSprite(modFilesB, entryPath, createDirectoryWorkspaceCache());
  assert.equal(modBReused.result.ok, true);
  assert.deepEqual(spriteSnapshot(modBReused), spriteSnapshot(modBFresh));
  assert.notDeepEqual(spriteSnapshot(modBReused), spriteSnapshot(modA));

  const modFilesMissing = new Map([[entryPath, { path: entryPath, source: entrySource }]]);
  const modMissingReused = compileWorkspaceSprite(modFilesMissing, entryPath, modCache);
  const modMissingFresh = compileWorkspaceSprite(
    modFilesMissing,
    entryPath,
    createDirectoryWorkspaceCache(),
  );
  assert.equal(modMissingReused.result.ok, false);
  assert.deepEqual(modMissingReused, modMissingFresh);

  // Record module cache: negative (null) and positive lookups bound to current source.
  const recCache: RecordModuleCache = new Map();
  const emptyMod = 'ashfox 1 module m {}';
  const brokenRecMod = 'ashfox 1 module m { export design D :';
  const validRecMod = (surface: string) =>
    `ashfox 1\nmodule m {\n  export design block_oak : block {\n    palette_key = oak_planks;\n    defaults = [rustic_floor];\n    form = full; surface = ${surface}; minecraft = "oak_planks";\n    tags = [wood];\n  }\n}\n`;
  const emptyScope = createRecordScope(['m.ashfox'], () => emptyMod, undefined, recCache);
  assert.equal(emptyScope.module('m.ashfox'), undefined);
  assert.equal(
    createRecordScope(['m.ashfox'], () => emptyMod, undefined, recCache).module('m.ashfox'),
    undefined,
  );
  const captureError = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    assert.fail('Expected error');
  };
  const reusedRecErr = captureError(() =>
    createRecordScope(['m.ashfox'], () => brokenRecMod, undefined, recCache),
  );
  const freshRecErr = captureError(() =>
    createRecordScope(['m.ashfox'], () => brokenRecMod, undefined, new Map()),
  );
  assert.equal((reusedRecErr as Error).message, (freshRecErr as Error).message);

  const validA = createRecordScope(
    ['m.ashfox'],
    () => validRecMod('oak_planks'),
    undefined,
    recCache,
  );
  const validARepeat = createRecordScope(
    ['m.ashfox'],
    () => validRecMod('oak_planks'),
    undefined,
    recCache,
  );
  assert.strictEqual(validARepeat.module('m.ashfox'), validA.module('m.ashfox'));
  const validBReused = createRecordScope(
    ['m.ashfox'],
    () => validRecMod('spruce_planks'),
    undefined,
    recCache,
  );
  const validBFresh = createRecordScope(
    ['m.ashfox'],
    () => validRecMod('spruce_planks'),
    undefined,
    new Map(),
  );
  assert.deepEqual(validBReused.records.all('block'), validBFresh.records.all('block'));
  assert.notDeepEqual(validBReused.records.all('block'), validA.records.all('block'));

  // Imported custom model cache: invalidate on transitive dependency edit, error, or package change.
  const baseBoard = stdLibs
    .get('std/asset/notice_board')!
    .replace('model notice_board {', 'model notice_board {\n  import "./dims.ashfox" as dims;')
    .replace('size = (28u, 16u, 4u);', 'size = (dims.board.width, 16u, 4u);');
  const dimsSource = (w: number) =>
    `ashfox 1\nmodule dims {\n  export design board { width : unit = ${w}u; }\n}\n`;
  const hutSource = [
    'ashfox 1',
    'structure test_hut {',
    '  import "./notice_board.ashfox" as board;',
    '  size = (5b, 5b, 5b);',
    '  palette { stone = stone_bricks; }',
    '  box { from = (0b, 0b, 0b); to = (1b, 1b, 1b); block = stone; }',
    '}',
  ].join('\n');
  const modelFiles = new Map([
    ['assets/structures/test_hut.ashfox', hutSource],
    ['assets/structures/notice_board.ashfox', baseBoard],
    ['assets/structures/dims.ashfox', dimsSource(28)],
  ]);
  const makeModelPackages = (name: string) => [
    {
      name,
      root: 'assets/structures',
      manifest: {
        format: 'ashfox-package' as const,
        version: 1 as const,
        entries: [{ name: 'test_hut', path: 'test_hut.ashfox' }],
        modules: [
          { subpath: './notice_board', path: 'notice_board.ashfox' },
          { subpath: './dims', path: 'dims.ashfox' },
        ],
        dependencies: [],
      },
    },
  ];
  const modelPkgs = makeModelPackages('structures');
  const modelCache = createDirectoryWorkspaceCache();
  const readModelFile = (p: string) => modelFiles.get(p);
  const g1 = collectStructureGraph('assets/structures/test_hut.ashfox', readModelFile, modelPkgs, {
    cache: modelCache,
  });
  const g1Repeat = collectStructureGraph(
    'assets/structures/test_hut.ashfox',
    readModelFile,
    modelPkgs,
    { cache: modelCache },
  );
  const customKey = 'assets/structures/test_hut.ashfox#board';
  assert.strictEqual(g1Repeat.customModels[customKey], g1.customModels[customKey]);
  assert.strictEqual(g1Repeat.profiles.get(customKey), g1.profiles.get(customKey));
  assert.deepEqual([...g1Repeat.customModelPaths], [...g1.customModelPaths]);

  modelFiles.set('assets/structures/dims.ashfox', dimsSource(44));
  const gEditedReused = collectStructureGraph(
    'assets/structures/test_hut.ashfox',
    readModelFile,
    modelPkgs,
    { cache: modelCache },
  );
  const gEditedFresh = collectStructureGraph(
    'assets/structures/test_hut.ashfox',
    readModelFile,
    modelPkgs,
    { cache: createDirectoryWorkspaceCache() },
  );
  assert.deepEqual(gEditedReused.profiles.get(customKey), gEditedFresh.profiles.get(customKey));
  assert.deepEqual(gEditedReused.customModels[customKey], gEditedFresh.customModels[customKey]);
  assert.deepEqual([...gEditedReused.customModelPaths], [...gEditedFresh.customModelPaths]);
  assert.notDeepEqual(gEditedReused.profiles.get(customKey), g1.profiles.get(customKey));

  const renamedPkgs = makeModelPackages('structures_alt');
  const gRenamedReused = collectStructureGraph(
    'assets/structures/test_hut.ashfox',
    readModelFile,
    renamedPkgs,
    { cache: modelCache },
  );
  const gRenamedFresh = collectStructureGraph(
    'assets/structures/test_hut.ashfox',
    readModelFile,
    renamedPkgs,
    { cache: createDirectoryWorkspaceCache() },
  );
  assert.deepEqual(gRenamedReused.profiles.get(customKey), gRenamedFresh.profiles.get(customKey));
  assert.notEqual(
    gRenamedReused.profiles.get(customKey)?.id,
    gEditedReused.profiles.get(customKey)?.id,
  );

  modelFiles.delete('assets/structures/dims.ashfox');
  const gMissingReusedErr = captureError(() =>
    collectStructureGraph('assets/structures/test_hut.ashfox', readModelFile, modelPkgs, {
      cache: modelCache,
    }),
  );
  const gMissingFreshErr = captureError(() =>
    collectStructureGraph('assets/structures/test_hut.ashfox', readModelFile, modelPkgs, {
      cache: createDirectoryWorkspaceCache(),
    }),
  );
  assert.equal((gMissingReusedErr as Error).message, (gMissingFreshErr as Error).message);

  // Eviction (delete, clear) and external replacement (set) drop cache-owned provenance immediately.
  const evictCache = createDirectoryWorkspaceCache();
  const sentinelPath = 'sentinel_pouch.ashfox';
  const evictedPath = 'evicted_pouch.ashfox';
  const sentinelFiles = new Map([[sentinelPath, { path: sentinelPath, source: seedSource }]]);
  const evictedFiles = new Map([[evictedPath, { path: evictedPath, source: seedSource }]]);
  const sentinelCompiled = compileWorkspaceSprite(sentinelFiles, sentinelPath, evictCache);
  const evictedCompiled = compileWorkspaceSprite(evictedFiles, evictedPath, evictCache);
  assert.equal(sentinelCompiled.result.ok, true);
  assert.equal(evictedCompiled.result.ok, true);
  const evictedEntry = evictCache.spriteProducts.get(evictedPath)!;

  evictCache.spriteProducts.delete(evictedPath);
  assert.strictEqual(
    compileWorkspaceSprite(sentinelFiles, sentinelPath, evictCache).result,
    sentinelCompiled.result,
  );
  evictCache.spriteProducts.set(evictedPath, evictedEntry);
  const afterDeleteRebuilt = compileWorkspaceSprite(evictedFiles, evictedPath, evictCache);
  assert.equal(afterDeleteRebuilt.result.ok, true);
  assert.notStrictEqual(afterDeleteRebuilt.result, evictedEntry.result);
  assert.strictEqual(
    compileWorkspaceSprite(evictedFiles, evictedPath, evictCache).result,
    afterDeleteRebuilt.result,
  );

  const beforeClearEntry = evictCache.spriteProducts.get(sentinelPath)!;
  evictCache.spriteProducts.clear();
  evictCache.spriteProducts.set(sentinelPath, beforeClearEntry);
  const afterClearRebuilt = compileWorkspaceSprite(sentinelFiles, sentinelPath, evictCache);
  assert.equal(afterClearRebuilt.result.ok, true);
  assert.notStrictEqual(afterClearRebuilt.result, beforeClearEntry.result);

  const liveEntry = evictCache.spriteProducts.get(sentinelPath)!;
  evictCache.spriteProducts.set(sentinelPath, { ...liveEntry });
  const afterReplaceRebuilt = compileWorkspaceSprite(sentinelFiles, sentinelPath, evictCache);
  assert.equal(afterReplaceRebuilt.result.ok, true);
  assert.notStrictEqual(afterReplaceRebuilt.result, liveEntry.result);

  // Primitive / undefined topKinds and null / object recordModules obey the same provenance rules.
  const primCache = createDirectoryWorkspaceCache();
  const primSprite = 'ashfox 1\nsprite tiny {\n}\n';
  assert.equal(readTopKind('p.ashfox', primSprite, primCache.topKinds), 'sprite');
  assert.equal(readTopKind('u.ashfox', '', primCache.topKinds), undefined);
  assert.equal(primCache.topKinds.has('u.ashfox'), true);
  primCache.topKinds.set('u.ashfox', 'model');
  assert.equal(readTopKind('u.ashfox', '', primCache.topKinds), undefined);
  primCache.topKinds.delete('p.ashfox');
  primCache.topKinds.set('p.ashfox', 'model');
  assert.equal(readTopKind('p.ashfox', primSprite, primCache.topKinds), 'sprite');
  primCache.topKinds.clear();
  assert.equal(readTopKind('p.ashfox', primSprite, primCache.topKinds), 'sprite');

  const evictRecCache: RecordModuleCache = new Map();
  const oakSource = validRecMod('oak_planks');
  const missingRec = createRecordScope(
    ['missing.ashfox'],
    () => undefined,
    undefined,
    evictRecCache,
  );
  assert.equal(missingRec.module('missing.ashfox'), undefined);
  assert.equal(evictRecCache.get('missing.ashfox'), null);
  const oakFirst = createRecordScope(
    ['m.ashfox'],
    () => oakSource,
    undefined,
    evictRecCache,
  ).module('m.ashfox')!;
  assert.ok(oakFirst);
  evictRecCache.delete('m.ashfox');
  evictRecCache.set('m.ashfox', oakFirst);
  const oakAfterDelete = createRecordScope(
    ['m.ashfox'],
    () => oakSource,
    undefined,
    evictRecCache,
  ).module('m.ashfox')!;
  assert.notStrictEqual(oakAfterDelete, oakFirst);
  assert.strictEqual(
    createRecordScope(['m.ashfox'], () => oakSource, undefined, evictRecCache).module('m.ashfox'),
    oakAfterDelete,
  );
  evictRecCache.set('m.ashfox', null);
  assert.ok(
    createRecordScope(['m.ashfox'], () => oakSource, undefined, evictRecCache).module('m.ashfox'),
  );
  evictRecCache.clear();
  evictRecCache.set('m.ashfox', oakAfterDelete);
  assert.notStrictEqual(
    createRecordScope(['m.ashfox'], () => oakSource, undefined, evictRecCache).module('m.ashfox'),
    oakAfterDelete,
  );
}
