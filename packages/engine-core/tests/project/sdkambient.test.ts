import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { environment } from '../../../library/sdk/spec/ambient';
import { WetnessController } from '../../../../packages/library/sdk/spec/wetness';
import { createWorldWeatherController } from '../../../../packages/library/sdk/three/adapters/v185';
import { projectSdkEnvironment } from '../../src/compiler/world/ambientDesign';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { generateRuntimeSdk } from '../../src';
import { probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { compileWithStdLook, repoSource, testWorldAmbient } from '../support/look';
import { registerTest } from '../support/pending';
import { ALL_STD_PRESETS, STD_AMBIENT_PATH, STD_AMBIENT_SOURCE } from '../support/worldparticles';

// 1. Pure data: weather rule diagnostics, compiled world ambient presets, weather controller uniforms & environment SSOT.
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
  assert.equal(state.weatherPresets.find((w) => w.preset === 'rain')?.precipPreset, effect);
  assert.equal(state.weatherPresets.find((w) => w.preset === 'clear')?.precipPreset, null);
  assert.ok(state.life?.ambientPresets?.splash);
  const expected = effect === 'rain' ? ALL_STD_PRESETS.rain!.colorStart : '#cc1188';
  assert.equal(state.life.ambientPresets[effect]?.colorStart, expected);
  assert.equal(Boolean(state.life.ambientPresets.rain), effect === 'rain');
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

assert.equal(
  fs.existsSync(path.resolve(__dirname, '../../../library/sdk/content/environment.ts')),
  false,
);
assert.deepEqual(environment, projectSdkEnvironment(repoSource()));

// 2. Real Chrome WebGL2 execution of ambientFade from the emitted particle shader.
const runAmbientFadeWebgl = async (): Promise<void> => {
  const gdRuntime = generateRuntimeSdk('godot', []).find(
    (f) => f.fileName === 'ashfox_runtime.gd',
  )!.content;
  const shader = JSON.parse(
    gdRuntime.split('const PARTICLE_SOURCE := ')[1]!.split('\n')[0]!,
  ) as string;
  const fadeFn = shader.match(/float ambientFade\([^)]*\)\s*\{[^}]+\}/)![0];
  const expected = [1, 0.84375, 0.5, 0.15625, 0];
  const probes = expected.map(
    (_, i) =>
      `vec4(ambientFade(vec3(${51 + 12 * i}.0, 1.0, 0.0), vec3(1.0, 0.0, 0.0), vec3(2.0, 2.0, 1.0), vec2(48.0, 96.0)), 0.0, 0.0, 1.0)`,
  );
  const [rows] = await runWebgl2Probes([
    {
      label: 'ambient-fade',
      glsl: fadeFn,
      main: probeSwitch(probes),
      count: probes.length,
    },
  ]);
  expected.forEach((exp, i) => {
    assert.ok(Math.abs(rows![i]![0] - exp) < 1e-5, `ambientFade[${i}]: ${rows![i]![0]} vs ${exp}`);
  });
  console.log('sdkambient: weather rules, environment SSOT & real WebGL2 ambientFade verified');
};

registerTest(runAmbientFadeWebgl());
