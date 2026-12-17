import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { environment } from '@ashfox/engine-core/exports/worldSdk';
import {
  DEFAULT_VIEW,
  resolveWorldObservationLook,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';
import { assertWorldWeatherOptions } from '../../src/observe/weather';
import { restoreEnv, snapshotEnv } from './support/environment';
import { commandOutput, runJson, withTempDir } from './support/observecheck';
import { withWeatherWorld } from './support/worldweather';

const verifyWorldBuild = (): Promise<void> =>
  withTempDir('ashfox-worldbuild-cli-', async (temp) => {
    const env = snapshotEnv();
    try {
      process.env.ASHFOX_BLOCKS_TILE_PX = '16';
      fs.mkdirSync(path.join(temp, 'assets/worlds'), { recursive: true });
      const worldPath = path.join(temp, 'assets/worlds/greenvale.ashfox');
      fs.writeFileSync(
        worldPath,
        `ashfox 1
world greenvale {
  terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 5; }
  look { preset = golden_hour; valley_mist { altitude = 18; density = 0.35; } }
  region peak { landform = continent; at = (0, 0); radius = 32; elevation = 18; climate = temperate; }
}`,
        'utf8',
      );
      const buildRes = await runJson('build', worldPath, '--json', '--no-cache');
      assert.equal(buildRes.ok, true);
      const buildDir = path.join(temp, 'assets/dist/greenvale/build');
      assert.equal((await runJson('check', buildDir, '--json')).ok, true);
      const exportDir = buildRes.result.exports[0].directory;
      for (const rel of [
        'greenvale.world.json',
        'world_horizon.glb',
        'world_canopy.glb',
        'chunks/c_0_0.glb',
        'chunks/c_0_0.height.bin',
        'chunks/c_0_0.nav.bin',
        'chunks/c_0_0.meta.json',
      ]) {
        assert.ok(fs.existsSync(path.join(exportDir, rel)), `missing ${rel}`);
      }
      const canopyManifest = JSON.parse(
        fs.readFileSync(path.join(exportDir, 'greenvale.world.json'), 'utf8'),
      ) as { canopyFile?: string };
      assert.equal(canopyManifest.canopyFile, 'world_canopy.glb');

      const populated = await runJson('build', worldPath, '--json');
      assert.equal(populated.result.bundleHash, buildRes.result.bundleHash);
      const worldSdkRes = await runJson('build', worldPath, '--sdk', 'three,unity,godot', '--json');
      assert.equal(worldSdkRes.result.bundleHash, buildRes.result.bundleHash);
      const sdkFiles = worldSdkRes.result.sdk as string[];
      assert.ok(sdkFiles.some((f) => f.endsWith('ashfox-three.ts')));
      assert.ok(sdkFiles.some((f) => f.endsWith('AshfoxRuntime.cs')));
      assert.ok(sdkFiles.some((f) => f.endsWith('ashfox_runtime.gd')));
      assert.match(
        fs.readFileSync(
          sdkFiles.find((f) => f.endsWith('ashfox-three.ts'))!,
          'utf8',
        ),
        /loadWorld\(/,
      );
    } finally {
      restoreEnv(env);
    }
  });

const verifyWorldWeatherOptions = async (): Promise<void> => {
  assert.deepEqual(resolveWorldObservationLook({}), {
    quality: 'high',
    weather: 'clear',
    wetness: 0,
    rain: 0,
  });
  assert.deepEqual(resolveWorldObservationLook({ weather: 'rain' }), {
    quality: 'high',
    weather: 'rain',
    wetness: environment.profiles.rain.precipIntensity,
    rain: environment.profiles.rain.precipIntensity,
  });
  assert.deepEqual(resolveWorldObservationLook({ weather: 'clear', wetness: 0.5, rain: 0 }), {
    quality: 'high',
    weather: 'clear',
    wetness: 0.5,
    rain: 0,
  });
  assert.deepEqual(resolveWorldObservationLook({ weather: 'snowstorm' }), {
    quality: 'high',
    weather: 'snowstorm',
    wetness: 0,
    rain: 0,
  });

  assert.doesNotThrow(() => assertWorldWeatherOptions('world', { ...DEFAULT_VIEW, camera: 'top' }));
  assert.doesNotThrow(() =>
    assertWorldWeatherOptions('world', {
      ...DEFAULT_VIEW,
      weather: 'rain',
      wetness: 0.6,
      rain: 0.8,
    }),
  );
  for (const overrides of [
    { weather: 'rain' },
    { wetness: 0.4 },
    { rain: 0.5 },
  ] as readonly Partial<ViewOptions>[]) {
    assert.throws(
      () => assertWorldWeatherOptions('world', { ...DEFAULT_VIEW, camera: 'top', ...overrides }),
      /camera = "top"/,
    );
  }
  assert.throws(
    () => assertWorldWeatherOptions('model', { ...DEFAULT_VIEW, weather: 'rain' }),
    /require a world source/,
  );
  assert.throws(
    () => assertWorldWeatherOptions('world', { ...DEFAULT_VIEW, wetness: 1.2 }),
    /must be in \[0, 1\]/,
  );

  await withWeatherWorld(async (worldPath) => {
    const diagnostic = /does not support weather, wetness, or rain/;
    const batchOut = path.join(path.dirname(worldPath), 'views');
    const batch = await commandOutput(
      ['render', worldPath, '--view', 'top_rain', '--output', batchOut],
      {
        timeout: 300000,
      },
    );
    assert.equal(batch.status, 2, batch.stdout + batch.stderr);
    const batchReply = JSON.parse(batch.stdout + batch.stderr);
    assert.equal(batchReply.error.code, 'observe.option');
    assert.match(batchReply.error.message, diagnostic);
    assert.ok(!fs.existsSync(batchOut), 'invalid weather batch must not emit a partial frame');

    const outDir = path.join(path.dirname(worldPath), 'single-top_rain');
    fs.mkdirSync(outDir, { recursive: true });
    const out = path.join(outDir, 'top_rain.png');
    const single = await commandOutput(
      ['render', worldPath, '--view', 'top_rain', '--output', out],
      {
        timeout: 300000,
      },
    );
    assert.equal(single.status, 2, single.stdout + single.stderr);
    const singleReply = JSON.parse(single.stdout + single.stderr);
    assert.equal(singleReply.error.code, 'observe.option');
    assert.match(singleReply.error.message, diagnostic);
    assert.ok(!fs.existsSync(out));
    assert.deepEqual(fs.readdirSync(outDir), []);
  });
};

void (async () => {
  await verifyWorldBuild();
  await verifyWorldWeatherOptions();
  console.log('world build and weather options cli tests ok');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
