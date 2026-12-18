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
import { makeDirectoryConfig, makePackage } from './harness';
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
for (const ignored of [
  'assets/drafts/wayfinder_dial.ashfox',
  'build/wayfinder_dial.ashfox',
  'exports/wayfinder_dial/wayfinder_dial.ashfox',
]) {
  assert.ok(!isDirectorySource(config, ignored));
}

// Every showcase asset file under a package must be declared once as an entry or module.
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
  assert.deepEqual(
    modulePaths.filter((p) => entrySet.has(p)),
    [],
    `disjoint entries/modules in ${pkg.name}`,
  );
  assert.deepEqual([...entryPaths, ...modulePaths].sort(), onDisk, `partition ${pkg.root}`);
}
for (const pkgName of ['models', 'sprites', 'sounds', 'worlds', 'structures', 'vfx']) {
  assert.ok(
    entryPackages.some((p) => p.name === pkgName),
    `missing entries in ${pkgName}`,
  );
}
const names = config.packages.flatMap((pkg) => pkg.manifest.entries.map((e) => e.name));
assert.equal(names.length, 35);
assert.equal(new Set(names).size, names.length);
assert.deepEqual(config.exports.map((o) => o.name).sort(), [...names].sort());
assert.equal(
  config.packages.reduce((s, p) => s + p.manifest.entries.length + p.manifest.modules.length, 0),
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
assert.equal(compiled.products.find((x) => x.entry.entryName === 'wayfinder_dial')!.kind, 'sprite');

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

const parityConfig = makeDirectoryConfig({
  name: 'sprite-parity',
  buildDir: 'build',
  entries: [],
  extra: {
    ignore: ['assets/drafts/**'],
    packages: [
      makePackage('items', 'assets/sprites', [{ name: 'apple', path: 'apple.ashfox' }]),
      makePackage(
        'shared_modules',
        'assets/module',
        [],
        [{ subpath: './shared', path: 'shared.ashfox' }],
      ),
    ],
    exports: [
      {
        name: 'apple',
        entry: { packageName: 'items', entryName: 'apple' },
        format: 'png',
        directory: 'exports/apple',
      },
    ],
  },
});

const expanded = readDirectoryWorkspace(parityConfig);
const extraEntries = Array.from({ length: DEFAULT_WORKSPACE_LIMITS.maxEntries }, (_, i) => ({
  name: `extra_${i}`,
  path: `extra_${i}.ashfox`,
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
          { shape: { kind: 'capsule', from: [8, 22], to: [11, 4], radius: 2.5 }, mode: 'add' },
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
assert.ok(repeat.ok && repeat.buildKey === compiled.buildKey);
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
changed.exports.forEach((e: { directory: string }) => (e.directory = 'dist/exports'));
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
  (e: unknown) =>
    e instanceof SpriteInputError &&
    e.detail.code === 'workspace.config' &&
    e.detail.pointer === '/version',
);

const dial = sliceFiles.find((f) => f.path === 'assets/sprites/wayfinder_dial.ashfox')!;
assert.equal(
  compileDirectoryWorkspace(
    sliceConfigSource,
    sliceFiles.map((f) =>
      f === dial
        ? {
            ...f,
            source: f.source.replace(
              'sprite wayfinder_dial {',
              'sprite wayfinder_dial { import "../../outside.ashfox" as external;',
            ),
          }
        : f,
    ),
    stdLibs,
  ).ok,
  false,
);
assert.throws(() => parseSpriteSource('\uFEFF' + dial.source, dial.path), /BOM/);
assert.throws(() => parseSpriteSource(dial.source + '\uD800', dial.path), /surrogate/);
assert.throws(
  () => parseSpriteSource(appleSource.replace('seed = 23;', 'seed = 23px;'), dial.path),
  /unitless/,
);
assert.throws(() => parseSpriteSource(JSON.stringify({ id: 'apple' }), 'apple.ashfox'), /ashfox 1/);
assert.equal(
  compileDirectoryWorkspace(
    sliceConfigSource,
    sliceFiles.map((f) =>
      f.path === 'assets/module/quay/quay.ashfox'
        ? {
            ...f,
            source: f.source.replace(
              'module quay {',
              'module quay { import "./quay.ashfox" as loop;',
            ),
          }
        : f,
    ),
    stdLibs,
  ).ok,
  false,
);

for (const kind of ['model', 'sprite', 'structure', 'vfx', 'sound'] as const) {
  assert.ok(compiled.products.some((x) => x.kind === kind));
}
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
      makePackage('probes', 'assets/models/probes', [
        { name: 'planter_probe', path: 'probe.ashfox' },
      ]),
    ],
    exports: [
      ...sliceConfig.exports,
      ...['planter_probe_long', 'planter_probe_short'].map((name) => ({
        name,
        format: 'glb',
        entry: { packageName: 'probes', entryName: name },
        directory: `dist/probes/${name}`,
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
assert.deepEqual(variantExportNames, ['planter_probe_long', 'planter_probe_short']);
assert.deepEqual(
  variantSliceConfig.exports.map((e) => `${e.entry.packageName}:${e.entry.entryName}`).sort(),
  ['probes:planter_probe_long', 'probes:planter_probe_short'],
);
assert.deepEqual(
  readDirectoryWorkspace(
    loadSlicedShowcaseWorkspace({ probes: ['planter_probe_short'] }, {}, probeWorkspace).cfg,
  ).exports,
  [],
);
const variantCompiled = compileDirectoryWorkspace(variantSliceCfg, variantSliceFiles, stdLibs);
assert.ok(
  variantCompiled.ok,
  variantCompiled.ok ? '' : JSON.stringify(variantCompiled.diagnostics),
);
assert.deepEqual(variantCompiled.products.map((p) => p.entry.entryName).sort(), [
  'planter_probe_long',
  'planter_probe_short',
]);

const twins = ['east', 'west'];
const probe = variantSliceConfig.packages.find((pkg) => pkg.name === 'probes')!;
const packages = twins.map((name) => ({ ...probe, name, root: `assets/models/${name}` }));
const twinFiles = packages.map(({ root }, i) => ({
  path: `${root}/probe.ashfox`,
  source: probeSource.replace('#111111', `#11111${i}`),
}));
const ids = twins.flatMap((pkg) => variantExportNames.map((name) => `${pkg}:${name}`));
const twinExports = ids.map((id) => {
  const [packageName, entryName] = id.split(':');
  const name = id.replace(':', '_');
  return { name, format: 'glb', entry: { packageName, entryName }, directory: `dist/${name}` };
});
const twinResult = compileDirectoryWorkspace(
  JSON.stringify({ ...JSON.parse(variantSliceCfg), packages, exports: twinExports }),
  twinFiles,
  stdLibs,
);
assert.ok(twinResult.ok, twinResult.ok ? '' : JSON.stringify(twinResult.diagnostics));
assert.deepEqual(
  twinResult.products.map((p) => {
    assert.ok(
      p.kind === 'model' && p.sourcePath === `assets/models/${p.entry.packageName}/probe.ashfox`,
    );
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
      makePackage('structures', 'assets/structures', [
        { name: 'broken_hut', path: 'broken_hut.ashfox' },
      ]),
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
  assert.ok(diag.location?.line === 3 && diag.location.span);
}

// Workspace cache provenance, invalidation, and eviction invariants.
{
  const geckoPath = 'shop.ashfox';
  const geckoSource = sliceFiles.find(
    (f) => f.path === 'assets/models/climbing_gecko.ashfox',
  )!.source;
  const editedGeckoSource = geckoSource.replace('model climbing_gecko', 'model gecko_two');
  assert.notEqual(editedGeckoSource, geckoSource);

  const modelCache = createDirectoryWorkspaceCache();
  assert.equal(inspectCachedSource(geckoSource, geckoPath, modelCache).id, 'climbing_gecko');
  const firstUnit = readUnit(modelCache.assetUnits, parseAssetSource, geckoSource, geckoPath);
  assert.strictEqual(
    readUnit(modelCache.assetUnits, parseAssetSource, geckoSource, geckoPath),
    firstUnit,
  );
  const freshEditedUnit = parseAssetSource(editedGeckoSource, geckoPath);
  const editedUnit = readUnit(
    modelCache.assetUnits,
    parseAssetSource,
    editedGeckoSource,
    geckoPath,
  );
  assert.equal(editedUnit.unit?.id, 'gecko_two');
  assert.deepEqual(editedUnit, freshEditedUnit);

  const unverifiedUnits = new Map([[geckoPath, parseAssetSource(geckoSource, geckoPath)]]);
  assert.deepEqual(
    readUnit(unverifiedUnits, parseAssetSource, editedGeckoSource, geckoPath),
    freshEditedUnit,
  );

  const soundA = 'ashfox 1 module tone_a { params { level = 0.5; } }';
  const soundB = 'ashfox 1 module tone_b { params { level = 0.5; } }';
  const spreadSound = { ...parseSoundUnit(soundA, 'tone.ashfox') };
  const soundUnits = new Map([['tone.ashfox', spreadSound]]);
  assert.strictEqual(readUnit(soundUnits, parseSoundUnit, soundA, 'tone.ashfox'), spreadSound);
  assert.equal(readUnit(soundUnits, parseSoundUnit, soundB, 'tone.ashfox').id, 'tone_b');

  const kindCache = createDirectoryWorkspaceCache();
  const spriteHeader = 'ashfox 1\nsprite shop_icon {\n}\n';
  assert.equal(
    readTopKind(geckoPath, spriteHeader, kindCache.topKinds),
    programTopKind(spriteHeader),
  );
  assert.equal(inspectCachedSource(geckoSource, geckoPath, kindCache).kind, 'model');
  assert.equal(readTopKind(geckoPath, spriteHeader, kindCache.topKinds), 'sprite');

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
  assert.ok(cachedCompile.ok && uncachedCompile.ok);
  assert.equal(cachedCompile.sourceHash, uncachedCompile.sourceHash);
  assert.equal(cachedCompile.buildKey, uncachedCompile.buildKey);
  assert.deepEqual(
    cachedCompile.products.map((p) => `${p.kind}:${p.entry.packageName}:${p.entry.entryName}`),
    uncachedCompile.products.map((p) => `${p.kind}:${p.entry.packageName}:${p.entry.entryName}`),
  );
}

{
  const seedPath = 'seed_pouch.ashfox';
  const seedSource = files.find((f) => f.path === 'assets/sprites/seed_pouch.ashfox')!.source;
  const spriteSnapshot = (c: ReturnType<typeof compileWorkspaceSprite>) =>
    c.result.ok
      ? {
          ok: true as const,
          paths: c.paths,
          json: JSON.stringify(c.result.products),
          rasters: c.result.products.map((p) => p.raster.rgba.copy()),
        }
      : { ok: false as const, paths: c.paths, diagnostics: c.result.diagnostics };
  const captureError = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      return error as Error;
    }
    assert.fail('Expected error');
  };

  const spriteCache = createDirectoryWorkspaceCache();
  const seedFiles = new Map([[seedPath, { path: seedPath, source: seedSource }]]);
  let seenCanvas: unknown;
  let reusedCanvas: unknown;
  const seedOrig = compileWorkspaceSprite(
    seedFiles,
    seedPath,
    spriteCache,
    undefined,
    (c) => (seenCanvas = c),
  );
  const seedRepeat = compileWorkspaceSprite(
    seedFiles,
    seedPath,
    spriteCache,
    undefined,
    (c) => (reusedCanvas = c),
  );
  assert.ok(seedOrig.result.ok && seedRepeat.result === seedOrig.result);
  assert.deepEqual(reusedCanvas, seenCanvas);

  const brokenSeed = new Map([[seedPath, { path: seedPath, source: 'ashfox 1 sprite broken {' }]]);
  const brokenReused = compileWorkspaceSprite(brokenSeed, seedPath, spriteCache);
  assert.ok(
    !brokenReused.result.ok && brokenReused.result.diagnostics[0]?.code === 'sprite.syntax',
  );
  assert.deepEqual(
    brokenReused,
    compileWorkspaceSprite(brokenSeed, seedPath, createDirectoryWorkspaceCache()),
  );

  spriteCache.spriteProducts.clear();
  const greenSeed = new Map([
    [seedPath, { path: seedPath, source: seedSource.replace('#783f2d', '#00ff00') }],
  ]);
  const greenReused = compileWorkspaceSprite(greenSeed, seedPath, spriteCache);
  assert.equal(greenReused.result.ok, true);
  assert.deepEqual(
    spriteSnapshot(greenReused),
    spriteSnapshot(compileWorkspaceSprite(greenSeed, seedPath, createDirectoryWorkspaceCache())),
  );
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
  const modFiles = (hex?: string) =>
    new Map(
      hex
        ? [
            [entryPath, { path: entryPath, source: entrySource }],
            [matPath, { path: matPath, source: matSource(hex) }],
          ]
        : [[entryPath, { path: entryPath, source: entrySource }]],
    );
  const modA = compileWorkspaceSprite(modFiles('#783f2d'), entryPath, modCache);
  assert.ok(
    modA.result.ok &&
      compileWorkspaceSprite(modFiles('#783f2d'), entryPath, modCache).result === modA.result,
  );
  const modB = compileWorkspaceSprite(modFiles('#00ff00'), entryPath, modCache);
  assert.equal(modB.result.ok, true);
  assert.deepEqual(
    spriteSnapshot(modB),
    spriteSnapshot(
      compileWorkspaceSprite(modFiles('#00ff00'), entryPath, createDirectoryWorkspaceCache()),
    ),
  );
  assert.notDeepEqual(spriteSnapshot(modB), spriteSnapshot(modA));
  const modMissing = compileWorkspaceSprite(modFiles(), entryPath, modCache);
  assert.equal(modMissing.result.ok, false);
  assert.deepEqual(
    modMissing,
    compileWorkspaceSprite(modFiles(), entryPath, createDirectoryWorkspaceCache()),
  );

  // Record module cache: negative (null) and positive lookups bound to current source.
  const recCache: RecordModuleCache = new Map();
  const scope = (src: string | undefined, cache: RecordModuleCache = recCache, p = 'm.ashfox') =>
    createRecordScope([p], () => src, undefined, cache);
  const validRecMod = (surface: string) =>
    `ashfox 1\nmodule m {\n  export design block_oak : block {\n    palette_key = oak_planks;\n    defaults = [rustic_floor];\n    form = full; surface = ${surface}; minecraft = "oak_planks";\n    tags = [wood];\n  }\n}\n`;
  assert.equal(scope('ashfox 1 module m {}').module('m.ashfox'), undefined);
  assert.equal(scope('ashfox 1 module m {}').module('m.ashfox'), undefined);
  assert.equal(
    captureError(() => scope('ashfox 1 module m { export design D :')).message,
    captureError(() => scope('ashfox 1 module m { export design D :', new Map())).message,
  );
  const validA = scope(validRecMod('oak_planks'));
  assert.strictEqual(
    scope(validRecMod('oak_planks')).module('m.ashfox'),
    validA.module('m.ashfox'),
  );
  const validB = scope(validRecMod('spruce_planks'));
  assert.deepEqual(
    validB.records.all('block'),
    scope(validRecMod('spruce_planks'), new Map()).records.all('block'),
  );
  assert.notDeepEqual(validB.records.all('block'), validA.records.all('block'));

  // Imported custom model cache: invalidate on transitive dependency edit, error, or package change.
  const baseBoard = stdLibs
    .get('std/asset/notice_board')!
    .replace('model notice_board {', 'model notice_board {\n  import "./dims.ashfox" as dims;')
    .replace('size = (28u, 16u, 4u);', 'size = (dims.board.width, 16u, 4u);');
  const dimsSource = (w: number) =>
    `ashfox 1\nmodule dims {\n  export design board { width : unit = ${w}u; }\n}\n`;
  const hutSource =
    'ashfox 1\nstructure test_hut {\n  import "./notice_board.ashfox" as board;\n  size = (5b, 5b, 5b);\n  palette { stone = stone_bricks; }\n  box { from = (0b, 0b, 0b); to = (1b, 1b, 1b); block = stone; }\n}';
  const modelFiles = new Map([
    ['assets/structures/test_hut.ashfox', hutSource],
    ['assets/structures/notice_board.ashfox', baseBoard],
    ['assets/structures/dims.ashfox', dimsSource(28)],
  ]);
  const makeModelPackages = (name: string) => [
    makePackage(
      name,
      'assets/structures',
      [{ name: 'test_hut', path: 'test_hut.ashfox' }],
      [
        { subpath: './notice_board', path: 'notice_board.ashfox' },
        { subpath: './dims', path: 'dims.ashfox' },
      ],
    ),
  ];
  const modelPkgs = makeModelPackages('structures');
  const modelCache = createDirectoryWorkspaceCache();
  const collect = (pkgs = modelPkgs, cache = modelCache) =>
    collectStructureGraph('assets/structures/test_hut.ashfox', (p) => modelFiles.get(p), pkgs, {
      cache,
    });
  const customKey = 'assets/structures/test_hut.ashfox#board';
  const g1 = collect();
  const g1Repeat = collect();
  assert.strictEqual(g1Repeat.customModels[customKey], g1.customModels[customKey]);
  assert.strictEqual(g1Repeat.profiles.get(customKey), g1.profiles.get(customKey));
  assert.deepEqual([...g1Repeat.customModelPaths], [...g1.customModelPaths]);

  modelFiles.set('assets/structures/dims.ashfox', dimsSource(44));
  const gEdited = collect();
  const gEditedFresh = collect(modelPkgs, createDirectoryWorkspaceCache());
  assert.deepEqual(gEdited.profiles.get(customKey), gEditedFresh.profiles.get(customKey));
  assert.deepEqual(gEdited.customModels[customKey], gEditedFresh.customModels[customKey]);
  assert.deepEqual([...gEdited.customModelPaths], [...gEditedFresh.customModelPaths]);
  assert.notDeepEqual(gEdited.profiles.get(customKey), g1.profiles.get(customKey));

  const renamedPkgs = makeModelPackages('structures_alt');
  const gRenamed = collect(renamedPkgs);
  assert.deepEqual(
    gRenamed.profiles.get(customKey),
    collect(renamedPkgs, createDirectoryWorkspaceCache()).profiles.get(customKey),
  );
  assert.notEqual(gRenamed.profiles.get(customKey)?.id, gEdited.profiles.get(customKey)?.id);

  modelFiles.delete('assets/structures/dims.ashfox');
  assert.equal(
    captureError(() => collect()).message,
    captureError(() => collect(modelPkgs, createDirectoryWorkspaceCache())).message,
  );

  // Eviction (delete, clear) and external replacement (set) drop cache-owned provenance immediately.
  const evictCache = createDirectoryWorkspaceCache();
  const sentinelFiles = new Map([
    ['sentinel_pouch.ashfox', { path: 'sentinel_pouch.ashfox', source: seedSource }],
  ]);
  const evictedFiles = new Map([
    ['evicted_pouch.ashfox', { path: 'evicted_pouch.ashfox', source: seedSource }],
  ]);
  const sentinelCompiled = compileWorkspaceSprite(
    sentinelFiles,
    'sentinel_pouch.ashfox',
    evictCache,
  );
  const evictedCompiled = compileWorkspaceSprite(evictedFiles, 'evicted_pouch.ashfox', evictCache);
  assert.ok(sentinelCompiled.result.ok && evictedCompiled.result.ok);
  const evictedEntry = evictCache.spriteProducts.get('evicted_pouch.ashfox')!;

  evictCache.spriteProducts.delete('evicted_pouch.ashfox');
  assert.strictEqual(
    compileWorkspaceSprite(sentinelFiles, 'sentinel_pouch.ashfox', evictCache).result,
    sentinelCompiled.result,
  );
  evictCache.spriteProducts.set('evicted_pouch.ashfox', evictedEntry);
  const afterDelete = compileWorkspaceSprite(evictedFiles, 'evicted_pouch.ashfox', evictCache);
  assert.ok(afterDelete.result.ok && afterDelete.result !== evictedEntry.result);
  assert.strictEqual(
    compileWorkspaceSprite(evictedFiles, 'evicted_pouch.ashfox', evictCache).result,
    afterDelete.result,
  );

  const beforeClear = evictCache.spriteProducts.get('sentinel_pouch.ashfox')!;
  evictCache.spriteProducts.clear();
  evictCache.spriteProducts.set('sentinel_pouch.ashfox', beforeClear);
  const afterClear = compileWorkspaceSprite(sentinelFiles, 'sentinel_pouch.ashfox', evictCache);
  assert.ok(afterClear.result.ok && afterClear.result !== beforeClear.result);

  const liveEntry = evictCache.spriteProducts.get('sentinel_pouch.ashfox')!;
  evictCache.spriteProducts.set('sentinel_pouch.ashfox', { ...liveEntry });
  const afterReplace = compileWorkspaceSprite(sentinelFiles, 'sentinel_pouch.ashfox', evictCache);
  assert.ok(afterReplace.result.ok && afterReplace.result !== liveEntry.result);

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
  assert.equal(
    scope(undefined, evictRecCache, 'missing.ashfox').module('missing.ashfox'),
    undefined,
  );
  assert.equal(evictRecCache.get('missing.ashfox'), null);
  const oakFirst = scope(oakSource, evictRecCache).module('m.ashfox')!;
  assert.ok(oakFirst);
  evictRecCache.delete('m.ashfox');
  evictRecCache.set('m.ashfox', oakFirst);
  const oakAfterDelete = scope(oakSource, evictRecCache).module('m.ashfox')!;
  assert.notStrictEqual(oakAfterDelete, oakFirst);
  assert.strictEqual(scope(oakSource, evictRecCache).module('m.ashfox'), oakAfterDelete);
  evictRecCache.set('m.ashfox', null);
  assert.ok(scope(oakSource, evictRecCache).module('m.ashfox'));
  evictRecCache.clear();
  evictRecCache.set('m.ashfox', oakAfterDelete);
  assert.notStrictEqual(scope(oakSource, evictRecCache).module('m.ashfox'), oakAfterDelete);
}
