import assert from 'node:assert/strict';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { exportDirectoryWorkspace } from '../../src/export/directory';
import { FROSTSPIRE_WORLD } from '../support/sealworlds';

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
  version: 2,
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
  const worldPath = 'assets/worlds/frostspire_basin.ashfox';
  const worldConfig = JSON.parse(config);
  Object.assign(worldConfig.packages[0].manifest, {
    entries: [{ name: 'frostspire_basin', path: 'worlds/frostspire_basin.ashfox' }],
    modules: [],
  });
  const worldFiles = [{ path: worldPath, source: FROSTSPIRE_WORLD }];
  const missing = run(true, worldFiles, JSON.stringify(worldConfig));
  assert.equal(missing.ok, false);
  assert.equal(counts.get('parseWorldSource ' + worldPath), 1);
  assert.deepEqual(missing, run(false, worldFiles, JSON.stringify(worldConfig)));
  assert.equal(counts.get('parseWorldSource ' + worldPath), 2);
} finally {
  for (const reset of restore) reset();
}
