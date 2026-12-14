import { sdkEnvironment } from '../support/environment';
import { environment } from '../../../library/sdk/content/environment';
import assert from 'node:assert/strict';
import { evaluateKernel } from '../support/glslkernel';
import { buildGodotWire } from '../../src/sdk/godot/worldWire';
import { effectRules } from '../../../../packages/library/sdk/spec/ambient';
import * as THREE from 'three';
import { WetnessController } from '../../../../packages/library/sdk/spec/wetness';
import { createWorldWeatherController } from '../../../../packages/library/sdk/three/adapters/v185';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { compileWithStdLook, testWorldAmbient } from '../support/look';
import { ALL_STD_PRESETS, STD_AMBIENT_PATH, STD_AMBIENT_SOURCE } from '../support/worldparticles';
import { ambientBody, bindings, transpileClass } from '../support/nativewire/godot';
import { rainGrid } from '../support/nativewire/godotrain';
import { godotAmbient } from '../support/nativewire/godotambient';
import { generateRuntimeSdk } from '../../src';

const gdRuntime = generateRuntimeSdk('godot', []).find(
  (f) => f.fileName === 'ashfox_runtime.gd',
)!.content;

const volumeClass = gdRuntime
  .split('class AmbientVolume extends CompositorEffect:')[1]!
  .split('\nclass ')[0]!;
function volumeMethod(name: string) {
  const body = volumeClass.split('func ' + name + '(')[1]?.split(/\n\t(?:static )?func /)[0];
  assert.ok(body, name);
  return body;
}

assert.match(
  volumeMethod('_notification'),
  /if what == NOTIFICATION_PREDELETE:\s+_free_resources\(\)/,
);
assert.match(volumeMethod('release'), /RenderingServer.call_on_render_thread\(_free_resources\)/);
const cleanup = volumeMethod('_free_resources');
assert.match(
  cleanup,
  /for rid in \[_target, _input, _sampler, _pipeline, _program\]:\s+if rid.is_valid\(\):\s+_device.free_rid\(rid\)/,
);
for (const rid of ['_target', '_input', '_sampler', '_pipeline', '_program']) {
  assert.ok(cleanup.includes(rid + ' = RID()'), rid);
}
assert.match(cleanup, /_size = Vector2i.ZERO\s+_device = null/);
assert.match(
  volumeMethod('_prepare'),
  /if _device == null:\s+_device = RenderingServer.get_rendering_device\(\)\s+if _device == null:\s+return false\s+if not _program.is_valid\(\):/,
);

const callback = volumeMethod('_render_callback');
const beforePrepare = callback.split('_prepare(')[0]!;
assert.match(
  beforePrepare,
  /var internal := buffers.get_internal_size\(\)\s+if internal.x < 1 or internal.y < 1:\s+return/,
);
assert.match(
  beforePrepare,
  /var scene := render_data.get_render_scene_data\(\)\s+if scene == null:\s+return/,
);
assert.ok(beforePrepare.includes('Vector2i(Vector2(internal) * scale).max(Vector2i.ONE)'));
assert.match(volumeMethod('_dispatch'), /var extent := _size if index == 0 else internal/);

// Each eye starts from the same world coordinates and shares the frame's jitter.
assert.equal(volumeClass.match(/_frame = /g)?.length, 1);
assert.match(volumeMethod('_next_jitter'), /_frame = \(_frame \+ 1\) % VOLUME_JITTER/);
assert.match(volumeMethod('_apply_view'), /data\[47\] = jitter/);
assert.ok(callback.includes('var world := _snapshot'));
assert.deepEqual(callback.trimEnd().split('\n').slice(-7), [
  '\t\tvar jitter := _next_jitter()',
  '\t\tfor eye in range(buffers.get_view_count()):',
  '\t\t\tvar data := world.duplicate()',
  '\t\t\tvar camera := scene.get_cam_transform().translated_local(scene.get_view_eye_offset(eye))',
  '\t\t\t_apply_view(data, camera, jitter)',
  '\t\t\t_apply_projection(data, scene.get_view_projection(eye))',
  '\t\t\t_dispatch(buffers, eye, data, internal)',
]);

assert.match(
  gdRuntime,
  /if not AmbientVolume\.has_light\(data\):\s+if _volume != null and _volume.enabled:\s+_volume.suspend\(\)\s+return\s+if _volume == null:[\s\S]*?_volume.publish\(data, _tier.volumetricScale\)\s+_volume.enabled = true/,
);
assert.match(volumeMethod('suspend'), /publish\(PackedFloat32Array\(\), 0\.0\)\s+enabled = false/);
assert.match(
  volumeMethod('_dispatch'),
  /_device.buffer_update\([\s\S]*?for index in range\(2\):[\s\S]*?_device.compute_list_dispatch\([\s\S]*?_record_dispatch\(\)/,
);

// Execute the emitted callback with two eyes, counting calls at the GPU boundary.
const renderSource = ['has_light', '_render_callback']
  .map((name) => ambientBody(volumeClass, name))
  .join('\n')
  .replace(': PackedFloat32Array', ': Array')
  .replace(': RenderData', ': Dictionary')
  .replace(' as RenderSceneBuffersRD', '')
  .replace('Vector2i(Vector2(internal) * scale).max(Vector2i.ONE)', 'internal')
  .replace('world.duplicate()', 'world.slice()')
  .replace(/^\t\t\t(_apply_view|_apply_projection|_dispatch)\(/gm, '\t\t\tvar result$1 := $1(');
const renderCode = transpileClass('Volume', renderSource.split('\n'));
function renderVolume(energy: number, halos: number, size = 68, scale = 0.5) {
  const snapshot = Array(size).fill(0);
  if (size > 43) snapshot[43] = Math.fround(energy);
  if (size > 50) snapshot[50] = halos;
  const eyes: number[] = [];
  let prepared = 0;
  const noop = () => {};
  const inputs = {
    ...bindings,
    _snapshot: snapshot,
    _scale: scale,
    _lock: { lock: noop, unlock: noop },
    _prepare: () => ++prepared,
    _next_jitter: noop,
    _apply_view: noop,
    _apply_projection: noop,
    _dispatch: (_buffers: object, eye: number) => eyes.push(eye),
  };
  const render = new Function(
    ...Object.keys(inputs),
    renderCode + '\nreturn Volume._render_callback;',
  )(...Object.values(inputs));
  render(0, {
    get_render_scene_buffers: () => ({
      get_internal_size: () => ({ x: 32, y: 32 }),
      get_view_count: () => 2,
    }),
    get_render_scene_data: () => ({
      get_cam_transform: () => ({ translated_local: noop }),
      get_view_eye_offset: noop,
      get_view_projection: noop,
    }),
  });
  return { prepared, eyes };
}
const idle = { prepared: 0, eyes: [] };
const lit = { prepared: 1, eyes: [0, 1] };
assert.deepEqual(renderVolume(0, 0), idle);
assert.deepEqual(renderVolume(-1, 0), idle);
assert.deepEqual(renderVolume(1, 0, 50), idle);
assert.deepEqual(renderVolume(1, 1, 68, 0), idle);
assert.deepEqual(renderVolume(2 ** -126, 0), lit);
assert.deepEqual(renderVolume(0, 1), lit);
assert.deepEqual(renderVolume(1, 2), lit);

const file = 'weather.ashfox';
const resolveWeather = (rule: string, disabled = false) => {
  const source = STD_AMBIENT_SOURCE.replace('effect = rain;', rule).replace('#e8ff7a', '#cc1188');
  const weather = disabled
    ? source.replace('precipitation = rain;', 'precipitation = none;')
    : source;
  return testWorldAmbient(file, new Map([[STD_AMBIENT_PATH, weather]]));
};
for (const rule of ['effect = firefly;', 'effect = chimney_smoke;', 'effect = unknown;']) {
  assert.throws(
    () => resolveWeather(rule, rule === 'effect = firefly;'),
    (error) => {
      assert.ok(error instanceof WorldInputError);
      const start = STD_AMBIENT_SOURCE.indexOf('effect = rain;') + rule.indexOf('= ') + 2;
      assert.equal(error.diagnostics[0]?.location?.span?.start.offset, start);
      return true;
    },
  );
}

const terrain = parseWorldSource(
  `ashfox 1
world weather_test {
  terrain { size = 128u; chunk_size = 64u; seed = 43; sea_level = 0; hydrology { rivers = 0; lakes = false; } }
  region mainland { landform = continent; at = (0, 0); radius = 58; elevation = 32; climate = temperate; blend = 12; }
}`,
  file,
);
for (const effect of ['rain', 'firefly'] as const) {
  const ambient = resolveWeather(`effect = ${effect};`);
  const world = compileWithStdLook(terrain, { file, structures: new Map() }, ambient);
  const manifest = JSON.parse(buildWorldManifestJson(world, [], false, []));
  readWorldManifest(manifest);
  const state: typeof world.worldState = manifest.worldState;
  const { life, weatherPresets } = state;
  assert.equal(weatherPresets.find((w) => w.preset === 'rain')?.precipPreset, effect);
  assert.equal(weatherPresets.find((w) => w.preset === 'clear')?.precipPreset, null);
  assert.ok(life?.ambientPresets?.splash);
  const expected = effect === 'rain' ? ALL_STD_PRESETS.rain!.colorStart : '#cc1188';
  assert.equal(life.ambientPresets[effect]?.colorStart, expected);
  assert.equal(Boolean(life.ambientPresets.rain), effect === 'rain');
  const gd = godotAmbient(gdRuntime, life, 'rain', 16384, 96, weatherPresets);
  assert.equal(gd.error, '');
  assert.equal(gd.weatherEffects.rain?.colorStart, expected);
  const wetness = new WetnessController();
  wetness.setWetness({ rainIntensity: 1 });
  const controller = createWorldWeatherController(new THREE.Group(), {
    wetness,
    worldState: state,
  });
  controller.update(0.016, 'noon');
  const mesh = controller.group.children[0];
  assert.ok(mesh instanceof THREE.Mesh && mesh.material instanceof THREE.ShaderMaterial);
  assert.equal(mesh.material.uniforms.uMode.value, 0);
  assert.equal(mesh.material.uniforms.uColor.value.getHexString(), expected.slice(1));
  controller.dispose();
  assert.equal(controller.group.children.length, 0);
}
assert.match(
  gdRuntime,
  /var p: Dictionary = _weather_effects\[kind\][\s\S]*?Color\(p.colorStart\).srgb_to_linear\(\)[\s\S]*?_set_particle_param\(mat, "tint", color\)/,
);

const box = {
  preset: 'firefly',
  shape: 'box',
  min: [0, 0, 0],
  max: [1, 1, 1],
  rateScale: 1,
  stageMask: 15,
};
// A retired row must consume neither a texture slot nor a visible bin.
const indexed = godotAmbient(
  gdRuntime,
  {
    ambientPresets: { firefly: ALL_STD_PRESETS.firefly, rain: ALL_STD_PRESETS.rain },
    ambientEmitters: [
      { ...box, preset: 'rain', seed: 'weather_rain_rain' },
      { ...box, seed: 'weather__firefly' },
    ],
  },
  'rain',
);
assert.equal(indexed.error, '');
assert.deepEqual(indexed.visible, [0]);
assert.deepEqual(indexed.pixels[6]!.slice(0, 2), [0.05, 0.18]);
assert.equal(indexed.pixels.length, 7);

// Extend only the projected catalog, leaving the runtime implementation unchanged.
const wire = buildGodotWire({
  drift: {
    motion: { initSpeedY: -3.75, spreadSpeed: 0.625 },
    weather: 'snowstorm',
    requiresRadius: true,
  },
  ...effectRules,
});
const customRuntime = gdRuntime.replace(buildGodotWire(), () => wire);
assert.notEqual(customRuntime, gdRuntime);
const point = {
  preset: 'drift',
  shape: 'point',
  position: [0, 0, 0],
  seed: 'fresh',
  rateScale: 1,
  stageMask: 15,
};
const drift = (item: object, weather = 'snowstorm') =>
  godotAmbient(
    customRuntime,
    { ambientPresets: { drift: ALL_STD_PRESETS.snow }, ambientEmitters: [item] },
    weather,
  );
assert.match(drift(point).error, /radius/);
assert.match(drift({ ...box, preset: 'drift', seed: 'fresh', radius: 2 }).error, /radius/);
const valid = { ...point, radius: 2 };
const packed = drift(valid);
assert.equal(packed.error, '');
assert.deepEqual(packed.pixels[1]!.slice(0, 3), [2, 2, 2]);
assert.deepEqual(packed.pixels[6]!.slice(0, 2), [-3.75, 0.625]);
assert.deepEqual(packed.visible, [0]);
assert.deepEqual(drift(valid, 'rain').visible, []);

const surviving = (count: number, limit?: number) =>
  godotAmbient(
    gdRuntime,
    {
      ambientPresets: { firefly: ALL_STD_PRESETS.firefly, rain: ALL_STD_PRESETS.rain },
      ambientEmitters: [
        ...Array(257).fill({ ...box, preset: 'rain', seed: 'weather_rain_rain' }),
        ...Array.from({ length: count }, (_, i) => ({ ...box, seed: String(i) })),
      ],
    },
    'rain',
    limit,
  );
const retired = surviving(0);
assert.equal(retired.error, '');
assert.deepEqual(retired.images, []);
assert.equal(retired.uploads, 0);
for (const n of [128, 129]) {
  const result = surviving(n);
  assert.equal(result.error, '');
  assert.deepEqual(result.images, [[1024, Math.ceil(n / 128)]]);
  assert.equal(result.uploads, 1);
  assert.equal(result.pixels.length, n * 8 - 1);
  assert.deepEqual(
    result.visible,
    Array.from({ length: n }, (_, i) => i),
  );
}
const oversized = surviving(128, 1023);
assert.match(oversized.error, /texture limit/);
assert.deepEqual(oversized.images, []);
assert.equal(oversized.uploads, 0);

let replacement: number | null | undefined;
const sample = (x: number, z: number) => {
  if (replacement !== undefined && x >= 0 && x < 8 && z >= 0 && z < 8) return replacement;
  return x > 64 || z > 64 ? null : Math.sin(x) * 3 + Math.cos(z) * 2;
};
const grid = rainGrid(gdRuntime, sample);
function compare(x: number, z: number, reads: number) {
  const actual = grid.sync(x, z);
  assert.equal(actual.reads, reads);
  assert.equal(actual.uploads, Number(reads > 0));
  const cold = rainGrid(gdRuntime, sample);
  Object.assign(cold.metadata, grid.metadata);
  assert.deepEqual(actual.data, cold.sync(x, z).data);
  return actual;
}
compare(0, 0, 4096);
grid.invalidate(15, 15);
assert.equal(compare(0, 0, 0).writes, 0);
assert.equal(compare(0.5, 0, 64).writes, 192);
compare(0.5, -0.5, 64);
compare(-1, 1, 4096 - 61 * 61);
for (replacement of [3.7, null, 20.12345678, -18.7654321, undefined]) {
  grid.invalidate(8, 8);
  grid.invalidate(8, 8);
  compare(-1, 1, 16 * 16);
}
grid.invalidate(8, 8);
compare(20, 1, 42 * 64 + 8 * 16);
compare(-90, -70, 4096);
for (let i = 0; i < 12; i++) {
  const { data } = grid.sync(100 + i * 32, 100);
  assert.ok(data.every((value) => value === 0));
}
assert.equal(Object.keys(grid.grids).length, 0);
compare(0, 0, 4096);
grid.metadata['8_8'] = {
  boxColliders: [{ minX: 0, minZ: 0, cellSize: 8, cols: 1, rows: 1, maxTopY: [7] }],
};
grid.invalidate(8, 8);
const roof = compare(0, 0, 256);
assert.equal(Object.keys(grid.grids).length, 1);
assert.match(gdRuntime, /_chunks\.erase\(key\)\s+_shelter_grids\.erase\(key\)/);
delete grid.grids['8_8'];
delete grid.metadata['8_8'];
grid.invalidate(8, 8);
assert.notDeepEqual(compare(0, 0, 256).data, roof.data);

function scene(items: object[], weather = 'clear', distance = 96) {
  const result = godotAmbient(
    gdRuntime,
    {
      ambientPresets: {
        firefly: ALL_STD_PRESETS.firefly,
        rain: ALL_STD_PRESETS.rain,
        ember: ALL_STD_PRESETS.ember,
      },
      ambientEmitters: items.map((item, i) => ({ ...item, seed: String(i) })),
    },
    weather,
    16384,
    distance,
  );
  assert.equal(result.error, '');
  return result.frame;
}

const volume = (x: number, end: number, z = 0) => ({
  ...box,
  min: [x, 0, z],
  max: [end, 1, z + 1],
  rateScale: 10000,
});
const spark = (x: number, preset = 'firefly') => ({
  ...point,
  position: [x, 0, 0],
  preset,
  rateScale: 10000,
});

// Local visits stay fixed when a separated population of five-cell boxes doubles.
for (const n of [128, 256]) {
  const remote = Array.from({ length: n }, (_, i) => volume(4096 + i * 480, 4480 + i * 480));
  const frame = scene([volume(-384, 0), ...remote, volume(0, 1), volume(-1536, 0)]);
  for (const x of [-1, 0, 1]) {
    const result = frame(x, 0);
    assert.equal(result.visits, 3);
    assert.deepEqual(
      result.rows.map((r) => r.x),
      [0, n + 1, n + 2],
    );
  }
}

// Exhaustive distance and mask reference across positive and negative X/Z edges.
const surfaces = [
  { ...volume(-768, 0), stageMask: 1 },
  { ...volume(-384, 384, -96), preset: 'rain', stageMask: 2 },
  volume(0, 768, 96),
  volume(-1, 1),
];
for (const weather of ['rain', 'clear']) {
  const frame = scene(surfaces, weather);
  for (const stage of [1, 2, 15]) {
    for (const x of [-769, -768, -767, -96, 0, 96, 767, 768, 769]) {
      for (const z of [-96, 0, 1, 96]) {
        const expected = surfaces.flatMap((item, i) => {
          const gap = (axis: number, v: number) =>
            Math.max(0, item.min[axis]! - v, v - item.max[axis]!);
          const eligible = item.stageMask & stage && (item.preset !== 'rain' || weather === 'rain');
          return eligible && Math.hypot(gap(0, x), gap(2, z)) < 96 ? [i] : [];
        });
        assert.deepEqual(
          frame(x, z, 65536, 8, stage)
            .rows.map((r) => r.x)
            .sort((a, b) => a - b),
          expected,
        );
      }
    }
  }
}

// Dense points stop at the mobile particle cap regardless of the overflow population.
for (const n of [256, 512]) {
  const result = scene(Array(n).fill(spark(1)), 'clear', 48)(0, 0, 4096);
  assert.equal(result.visits, 16);
  assert.equal(result.rows.length, 16);
  assert.equal(result.writes.length, 4096);
}
for (const [distance, cap] of [
  [48, 4096],
  [128, 65536],
] as const) {
  const frame = scene([...Array(8).fill(volume(-2, -1)), spark(1)], 'clear', distance);
  for (const x of [-0.25, 0.25]) {
    const rows = frame(x, 0, cap).rows;
    assert.deepEqual(
      rows.map((r) => [r.x, r.y]),
      Array.from({ length: 9 }, (_, i) => [
        i,
        i === 0 ? 256 : Math.min(512, cap - 256 - (i - 1) * 512),
      ]),
    );
  }
}
// A later volume in the first bucket cannot displace a point in the second.
// Exhausted draw slots still admit rows in an existing bucket.
const mixed = scene([volume(-2, -1), spark(1), spark(-1, 'ember')]);
assert.deepEqual(
  mixed(0, 0, 512, 2).rows.map((r) => r.x),
  [0, 1],
);
assert.deepEqual(
  mixed(0, 0, 512, 1).rows.map((r) => r.x),
  [0, 2],
);
assert.deepEqual(mixed(0, 0, 512, 0).rows, []);

const full = scene([...Array(128).fill(volume(-1, 1)), volume(72, 73)], 'clear', 128);
assert.equal(full(0, 0).writes.length, 65536);
assert.deepEqual(full(2, 0).writes, []);
const ranges = scene([volume(-1, 1), volume(72, 73), volume(0, 1)]);
const initial = ranges(0, 0, 600);
assert.equal(initial.writes.length, 600);
const slots = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const moved = ranges(1, 0, 600);
for (const { rows } of [initial, moved]) {
  const layout = rows.flatMap((r) => [r.x, r.y, r.w]);
  assert.deepEqual(layout, [0, 512, 0, 1, 88, 512]);
}
assert.ok(moved.rows[1]!.z > initial.rows[1]!.z);
assert.deepEqual([moved.writes.length, moved.bufferUploads], [0, 0]);
assert.equal(initial.bufferUploads, 1);
assert.deepEqual(ranges(1, 0, 560).writes, []);
assert.deepEqual(ranges(1, 0, 600).writes, slots(560, 40));
assert.deepEqual(ranges(-25, 0, 600).writes, slots(512, 88));
assert.deepEqual(ranges(0, 0, 800).writes, slots(512, 288));
assert.deepEqual(ranges(-25, 0, 800).writes, slots(512, 288));
// Crossing the capacity boundary resets all custom data, including the stable prefix.
const grow = scene([volume(-1, 1), volume(-1, 1)]);
assert.equal(grow(0, 0, 512).writes.length, 512);
assert.deepEqual(grow(0, 0, 513).writes, slots(0, 513));
assert.deepEqual(grow(0, 0, 514).writes, [513]);

const shader = JSON.parse(gdRuntime.split('const PARTICLE_SOURCE := ')[1]!.split('\n')[0]!);
assert.ok(shader.includes('tint.a *= ambientFade(ambient_eye, origin.xyz, bounds, ambient_range)'));
assert.match(gdRuntime, /var weather: bool = mat\.shader == _vfx_shaders\.get\("weather"\)/);
assert.ok(gdRuntime.includes('"ambient_range", Vector2(radius * PARTICLE_FADE, radius)'));
[1, 0.84375, 0.5, 0.15625, 0].forEach((expected, i) => {
  const eye = [51 + 12 * i, 1, 0];
  const args = [eye, [1, 0, 0], [2, 2, 1], [48, 96]];
  assert.equal(evaluateKernel(shader, 'ambientFade', args), expected);
});

assert.deepEqual(environment, sdkEnvironment());
