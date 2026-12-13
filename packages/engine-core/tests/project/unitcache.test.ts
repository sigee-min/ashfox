import assert from 'node:assert/strict';
import { inspectNativeSource, type NativeSourceMetadata } from '../../src/project/directory/source';
import {
  CAMERA_STD_MODULE,
  WORLD_LOOK_STD_MODULE,
  WORLD_IMPLICIT_STD_MODULES,
} from '../../src/project/stdlib/resolve';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { createDirectoryWorkspaceCache } from '../../src/compiler/directory/cache';
import { inspectCachedSource } from '../../src/compiler/directory/layout';
import { prepareWorkspaceInputs } from '../../src/compiler/directory/compileCore';
import { prepareDirectoryWorld } from '../../src/compiler/directory/world';
import { exportDirectoryWorkspace } from '../../src/export/directory';
import {
  HAMLET_CONFIGURATION,
  HAMLET_MODEL_PATH,
  HAMLET_WORLD_PATH,
  hamletFiles,
} from '../support/hamlet';
import { loadStdLibsCached } from '../support/stdlibs';

const names = ['alpha', 'beta', 'gamma', 'delta'];
const entries = names.flatMap((name) => [
  { name, path: `sounds/${name}.ashfox` },
  { name: `spark_${name}`, path: `vfx/spark_${name}.ashfox` },
]);
const modules = ['kit', 'colors'].map((name) => ({
  subpath: './' + name,
  path: `module/${name}.ashfox`,
}));
const config = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'unit_cache',
  packages: [
    {
      name: 'effects',
      root: 'assets',
      manifest: { format: 'ashfox-package', version: 1, dependencies: [], entries, modules },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
const padding = ' '.repeat(18000);
const files = [
  {
    path: 'assets/module/kit.ashfox',
    source: `ashfox 1
 module kit { ${padding}
   export voice hit : noise { color = white; gain { env = ad; attack = 0ms; peak = 0.5; } }
 }`,
  },
  {
    path: 'assets/module/colors.ashfox',
    source: `ashfox 1
 module colors { ${padding}
   export palette Glow { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }
 }`,
  },
  ...entries.map(({ name, path }) => ({
    path: 'assets/' + path,
    source: path.startsWith('sounds/')
      ? `ashfox 1
 sound ${name} {
 import "../module/kit.ashfox" as ${name}_kit;
 profile = ui; duration = 100ms; seed = 7;
 seq main { step attack { voice = ${name}_kit.hit; at = 0s; duration = 60ms; } }
 master { peak = -2db; }
 }`
      : `ashfox 1
 vfx ${name} {
 import "../module/colors.ashfox" as ${name}_colors;
 duration = 0.65s; fps = 30; loop = once; palette = ${name}_colors.Glow;
 element main : slash_arc {
 at = 0.10s..0.34s; blend = additive; radius = 7u..18u; arc = -75deg..95deg;
 pitch = 14deg; position = (0u, 2u, 0u); rotation = (15deg, 0deg, 0deg); spin = 90deg;
 texture slash_streak { posterize = 4; bristles = 60%; }
 dissolve directional_wipe { frames = 10; edge_glow = core; }
 scale = 0.85 -> 1.10 ease_out -> 1.18;
 }
 emitter sparks : voxel_burst {
 at = 0.13s..0.62s; seed = 42; count = 24; shape = cone(55deg, 3u);
 particle = shard; speed = 18u..34u; life = 0.25s..0.55s; gravity = -28u;
 drag = 1.4; turbulence = curl(1.8, 7u);
 ground { y = 0u; bounce = 45%; friction = 70%; }
 size_over_life = 1.2u -> 0.9u -> 0u;
 color_over_life = core -> mid -> edge;
 }
 }`,
  })),
];

const counts = new Map<string, number>();
const watch = (owner: object, key: string) => {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key)!;
  const parse = Reflect.get(owner, key);
  Object.defineProperty(owner, key, {
    configurable: true,
    value: (source: string, path: string) => {
      const unit = parse(source, path);
      if (key === 'parseAssetSource' && !unit.unit) return unit;
      const id = key + ' ' + path;
      counts.set(id, (counts.get(id) ?? 0) + 1);
      return unit;
    },
  });
  return () => Object.defineProperty(owner, key, descriptor);
};
const run = (cached: boolean, input = files, configuration = config) => {
  counts.clear();
  return exportDirectoryWorkspace(configuration, input, evaluateStructureQuality, cached);
};
const checkWorldDependencies = () => {
  const spritePath = 'assets/sprites/flora/short_grass.ashfox';
  const configuration = JSON.parse(HAMLET_CONFIGURATION);
  configuration.packages.push({
    name: 'sprites',
    root: 'assets/sprites',
    manifest: {
      format: 'ashfox-package',
      version: 1,
      dependencies: [],
      modules: [],
      entries: [{ name: 'short_grass', path: 'flora/short_grass.ashfox' }],
    },
  });
  const input = [
    ...hamletFiles(),
    {
      path: spritePath,
      source: `ashfox 1
sprite short_grass {
  export material grass { ramp { mode = auto; base = #509a44; preset = organic; } }
  profile = tile;
  canvas = (64px, 64px);
  export material leaf { ramp { mode = auto; base = #62a347; preset = organic; } }
  fill base { material = grass; pattern dither { mode = bayer; density = 0.5; to_material = leaf; } }
}`,
    },
  ];
  const keys = ['parseAssetSource ' + HAMLET_MODEL_PATH, 'parseSpriteSource ' + spritePath];
  const compile = (cached: boolean) => {
    counts.clear();
    const prep = prepareWorkspaceInputs(
      JSON.stringify(configuration),
      input,
      cached,
      loadStdLibsCached(),
    );
    assert.ok(!prep.failure);
    const { paths, world } = prepareDirectoryWorld(
      prep.filesByPath,
      HAMLET_WORLD_PATH,
      prep.config.packages,
      prep.effectiveSettings,
      prep.cache,
    );
    const sprite = world.floraSprites?.get('short_grass');
    assert.ok(sprite);
    return { paths, state: world.worldState, png: sprite.png };
  };
  const cached = compile(true);
  assert.ok(cached.paths.has(HAMLET_MODEL_PATH));
  assert.ok(cached.paths.has(spritePath));
  for (const key of keys) assert.equal(counts.get(key), 1, key);
  assert.deepEqual(cached, compile(false));
  for (const key of keys) assert.ok(counts.get(key)! > 1, key);
};

const checkPropVariants = () => {
  const path = 'assets/models/props/wall.ashfox';
  const source = `ashfox 1
model wall {
  variant ivy { height = 12u; }
  variant moss { height = 6u; }
}`;
  const cache = createDirectoryWorkspaceCache();
  const meta = inspectCachedSource(source, path, cache);
  assert.deepEqual(meta.variantIds, ['wall_ivy', 'wall_moss']);
  assert.equal(inspectCachedSource(source, path, cache), meta);
  assert.equal(counts.get('parseAssetSource ' + path), 1);
};

const inspector =
  (cache: ReturnType<typeof createDirectoryWorkspaceCache>) =>
  (
    source: string,
    path: string,
    kind: NativeSourceMetadata['kind'],
    implicit: readonly string[] = [],
  ) => {
    const layout = inspectCachedSource(source, path, cache);
    assert.equal(layout.kind, kind);
    assert.equal(inspectCachedSource(source, path, cache), layout);
    assert.deepEqual(inspectCachedSource(source, path), layout);
    assert.deepEqual(inspectNativeSource(source, path), {
      ...layout,
      imports: [...layout.imports, ...implicit],
    });
    return layout;
  };
const checkEffectSources = () => {
  const cache = createDirectoryWorkspaceCache();
  const inspect = inspector(cache);
  for (const [file, kind, imports] of [
    [files[0]!, 'module', []],
    [files[1]!, 'module', []],
    [files[2]!, 'sound', ['../module/kit.ashfox']],
    [files[3]!, 'vfx', ['../module/colors.ashfox']],
  ] as const) {
    assert.deepEqual(inspect(file.source, file.path, kind).imports, imports);
  }
  assert.ok(cache.soundUnits.has(files[0]!.path));
  assert.ok(cache.vfxUnits.has(files[1]!.path));
};

const checkInspection = () => {
  const inspect = inspector(createDirectoryWorkspaceCache());
  const presets = [CAMERA_STD_MODULE, WORLD_LOOK_STD_MODULE];
  const model = inspect(
    'ashfox 1\nmodel wall { variant ivy {} variant moss {} }',
    'wall.ashfox',
    'model',
    presets,
  );
  assert.deepEqual(model.variantIds, ['wall_ivy', 'wall_moss']);
  const structure = inspect(
    `ashfox 1
structure hut {
  size = (4b, 4b, 4b);
  palette { stone = "minecraft:stone"; }
  set { at = (0b, 0b, 0b); block = stone; }
}`,
    'hut.ashfox',
    'structure',
    presets,
  );
  assert.deepEqual(structure.imports, []);
  const world = inspect(
    `ashfox 1
world isle {
  terrain { size = 64u; chunk_size = 64u; seed = 2; }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
}`,
    'isle.ashfox',
    'world',
  );
  assert.deepEqual(world.imports, WORLD_IMPLICIT_STD_MODULES);
  inspect(
    `ashfox 1
sprite grass {
  export material leaf { ramp { mode = auto; base = #509a44; preset = organic; } }
  profile = tile; canvas = (64px, 64px);
  fill base { material = leaf; }
}`,
    'grass.ashfox',
    'sprite',
  );
};

const checkModules = () => {
  const cache = createDirectoryWorkspaceCache();
  for (const [id, body, units] of [
    ['empty', '', cache.assetUnits],
    [
      'maskkit',
      'export mask m { width = 64px; height = 64px; rect r { x = 4px; y = 4px; width = 56px; height = 56px; } }',
      cache.spriteUnits,
    ],
    [
      'blocks',
      'palette { stone = "minecraft:stone"; } export prefab Wall { set { at = (0b, 0b, 0b); block = stone; } }',
      cache.structureUnits,
    ],
  ] as const) {
    const source = `ashfox 1\nmodule ${id} { ${body} }`;
    const path = id + '.ashfox';
    const layout = inspectCachedSource(source, path, cache);
    assert.deepEqual(layout, { kind: 'module', id, imports: [], outputs: [] });
    assert.deepEqual(inspectNativeSource(source, path), layout);
    assert.ok(units.has(path), id);
  }
  // An empty module is valid in multiple grammars. Asset parsing wins before fallback.
  assert.equal(cache.assetUnits.get('empty.ashfox')?.unit?.kind, 'module');
  assert.equal(cache.spriteUnits.has('empty.ashfox'), false);
  assert.equal(cache.structureUnits.has('empty.ashfox'), false);
  const broken = 'ashfox 1\nmodule broken { invalid ??? }';
  assert.throws(
    () => inspectCachedSource(broken, 'broken.ashfox', cache),
    (error) => {
      assert.ok(error instanceof Error);
      assert.throws(() => inspectNativeSource(broken, 'broken.ashfox'), { message: error.message });
      return true;
    },
  );
  assert.equal(cache.inspected.has('broken.ashfox'), false);
};

checkEffectSources();
checkInspection();
checkModules();

const restore = [
  watch(require('@ashfox/audio-core'), 'parseSoundUnit'),
  watch(require('../../src/project/vfx/source'), 'parseVfxSource'),
  watch(require('../../src/project/world'), 'parseWorldSource'),
];
try {
  const cached = run(true);
  assert.ok(cached.ok, cached.ok ? undefined : JSON.stringify(cached.diagnostics));
  assert.equal(cached.products.length, entries.length);
  assert.equal(counts.size, files.length);
  for (const [id, count] of counts) assert.equal(count, 1, id);
  const cold = run(false);
  assert.deepEqual(cached, cold);
  for (const key of [
    'parseSoundUnit assets/module/kit.ashfox',
    'parseVfxSource assets/module/colors.ashfox',
  ]) {
    assert.equal(counts.get(key), names.length + 1, key);
  }
  assert.equal(counts.get('parseVfxSource assets/vfx/spark_alpha.ashfox'), 2);
  const invalid = files.map((file) => ({
    ...file,
    source: file.source.replace('beta_kit.hit', 'beta_kit.missing'),
  }));
  const failed = run(true, invalid);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed, run(false, invalid));
  assert.deepEqual(run(true), cached);
  const worldPath = 'assets/worlds/river_probe.ashfox';
  const worldConfig = JSON.parse(config);
  Object.assign(worldConfig.packages[0].manifest, {
    entries: [{ name: 'river_probe', path: 'worlds/river_probe.ashfox' }],
    modules: [],
  });
  const worldFiles = [
    {
      path: worldPath,
      source: `ashfox 1
 world river_probe {
 import "./missing.ashfox" as missing;
 terrain { size = 64u; chunk_size = 64u; seed = 1; }
 settlement test { at = (0,0); radius = 15; buildings { missing as shed; } }
 }`,
    },
  ];
  const missing = run(true, worldFiles, JSON.stringify(worldConfig));
  assert.equal(missing.ok, false);
  assert.equal(counts.get('parseWorldSource ' + worldPath), 1);
  assert.deepEqual(missing, run(false, worldFiles, JSON.stringify(worldConfig)));
  assert.equal(counts.get('parseWorldSource ' + worldPath), 2);
  restore.push(
    watch(require('../../src/project/program/asset/parse'), 'parseAssetSource'),
    watch(require('../../src/project/sprite/source'), 'parseSpriteSource'),
  );
  checkWorldDependencies();
  checkPropVariants();
} finally {
  for (const reset of restore) reset();
}
