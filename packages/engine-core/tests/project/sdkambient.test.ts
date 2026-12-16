import { environment } from '../../../library/sdk/spec/ambient';
import { projectSdkEnvironment } from '../../src/compiler/world/ambientDesign';
import { loadStdLibsCached } from '../support/stdlibs';
import { virtualLibrarySpecifierFromPath } from '../../src/project/stdlib/resolve';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { evaluateKernel } from '../support/glslkernel';
import * as THREE from 'three';
import { WetnessController } from '../../../../packages/library/sdk/spec/wetness';
import { createWorldWeatherController } from '../../../../packages/library/sdk/three/adapters/v185';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { compileWithStdLook, testWorldAmbient } from '../support/look';
import { ALL_STD_PRESETS, STD_AMBIENT_PATH, STD_AMBIENT_SOURCE } from '../support/worldparticles';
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
assert.match(gdRuntime, /_chunks\.erase\(key\)\s+_shelter_grids\.erase\(key\)/);

const shader = JSON.parse(gdRuntime.split('const PARTICLE_SOURCE := ')[1]!.split('\n')[0]!);
assert.ok(shader.includes('tint.a *= ambientFade(ambient_eye, origin.xyz, bounds, ambient_range)'));
assert.match(gdRuntime, /var weather: bool = mat\.shader == _vfx_shaders\.get\("weather"\)/);
assert.ok(gdRuntime.includes('"ambient_range", Vector2(radius * PARTICLE_FADE, radius)'));
[1, 0.84375, 0.5, 0.15625, 0].forEach((expected, i) => {
  const eye = [51 + 12 * i, 1, 0];
  const args = [eye, [1, 0, 0], [2, 2, 1], [48, 96]];
  assert.equal(evaluateKernel(shader, 'ambientFade', args), expected);
});

assert.equal(
  fs.existsSync(path.resolve(__dirname, '../../../library/sdk/content/environment.ts')),
  false,
  'legacy sdk/content/environment.ts must stay deleted',
);
const std = loadStdLibsCached();
assert.deepEqual(
  environment,
  projectSdkEnvironment((logicalPath) => {
    const spec = virtualLibrarySpecifierFromPath(logicalPath);
    return spec ? std.get(spec) : undefined;
  }),
);
