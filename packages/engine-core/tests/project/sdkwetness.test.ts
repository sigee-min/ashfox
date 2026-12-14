import { environment } from '../../src/compiler/world/weather';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { generateAllRuntimeSdks } from '../../src';
import {
  SHADER_CORE_MODULES,
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreModule,
} from '../../../../packages/library/sdk/shader-core/emit';
import {
  DEFAULT_WETNESS_STATE,
  WetnessController,
  weatherRainTarget,
  weatherSnowTarget,
} from '../../../../packages/library/sdk/spec';
import { evaluateKernel } from '../support/glslkernel';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const coreSource = (module: ShaderCoreModule): string =>
  readRepo(`packages/library/sdk/shader-core/${module}.core.glsl`);
const CORE_SOURCES = new Map<ShaderCoreModule, string>(
  SHADER_CORE_MODULES.map((module) => [module, coreSource(module)]),
);

// Evaluate the actual canonical and projected extinction function at two local clarity inputs.
{
  const args = [[0.8, 0.4, 0.2], [0.2, 0.1, 0.05], 0.5] as const;
  for (const source of [
    coreSource('waterOptics'),
    readRepo('packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl'),
    readRepo('packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader'),
    readRepo('packages/library/sdk/unity/adapters/v6/shaders/WaterKernels.hlsl').replaceAll(
      'lerp(',
      'mix(',
    ),
  ]) {
    const opaque = evaluateKernel(source, 'ashfoxWaterExtinction', [
      ...args,
      0,
    ]) as readonly number[];
    const clear = evaluateKernel(source, 'ashfoxWaterExtinction', [
      ...args,
      1,
    ]) as readonly number[];
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(opaque[i]! - (args[0][i]! + args[1][i]!) * 0.5 * 1.35) < 1e-7);
      assert.ok(Math.abs(clear[i]! - (args[0][i]! + args[1][i]!) * 0.5 * 0.5) < 1e-7);
    }
  }
}

// 1. Canonical WetnessController physics & weather mapping (#362).
{
  assert.equal(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0.72 }), 0.72);
  assert.equal(weatherRainTarget({ precipKind: environment.profiles.rain.precipKind }), 1);
  assert.equal(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0 }), 0);
  assert.equal(
    weatherSnowTarget({ ...environment.profiles.snowstorm, precipIntensity: 0.85 }),
    0.85,
  );
  assert.equal(weatherSnowTarget({ precipKind: environment.profiles.snowstorm.precipKind }), 1);
  assert.equal(weatherSnowTarget({ ...environment.profiles.snowstorm, precipIntensity: 0 }), 0);
  const nonRain = [
    environment.profiles.clear,
    environment.profiles.snowstorm,
    environment.profiles.ashfall,
  ].map((p) => weatherRainTarget({ ...p, precipIntensity: 0.7 }));
  assert.deepEqual(nonRain, [0, 0, 0]);

  const ctrl = new WetnessController();
  assert.deepEqual(ctrl.getState(), DEFAULT_WETNESS_STATE);
  assert.equal(ctrl.getRippleTime(), 0);
  ctrl.setTargetRain(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0.72 }));
  const early = ctrl.update(12);
  assert.ok(early.rainIntensity > 0.65 && early.surfaceWetness > 0.25);
  assert.ok(ctrl.getRippleTime() > 0, 'ripple time advances in rain');
  const soaked = ctrl.update(240);
  assert.ok(soaked.surfaceWetness > 0.95 && soaked.puddleCoverage > 0.5);
  ctrl.setTargetRain(weatherRainTarget({ ...environment.profiles.clear, precipIntensity: 0 }));
  const drying = ctrl.update(45);
  assert.ok(drying.rainIntensity < 0.01);
  assert.ok(drying.surfaceWetness < soaked.surfaceWetness && drying.surfaceWetness > 0.4);
  assert.ok(drying.puddleCoverage > 0.4, 'puddles drain slower than surface wetness');
  const cl = ctrl.setWetness({
    rainIntensity: 9,
    surfaceWetness: -4,
    puddleCoverage: NaN,
  });
  assert.deepEqual(
    [cl.rainIntensity, cl.surfaceWetness, cl.puddleCoverage],
    [1, 0, drying.puddleCoverage],
  );
}

// 2. Direct GLSL kernel math: dry-mode invariance, indoor dry masking, eave gradient, wet darkening.
{
  const src = `${coreSource('noise')}\n${coreSource('wetness')}`;
  const dryMask = evaluateKernel(src, 'ashfoxWetSkyMask', [1.0, 0.0, 0.02]) as number;
  assert.equal(dryMask, 0, 'dry mode yields zero wet mask');
  const indoorMask = evaluateKernel(src, 'ashfoxWetSkyMask', [0.0, 1.0, 0.02]) as number;
  assert.equal(indoorMask, 0, 'indoor _SKY_EXPOSURE = 0 stays completely dry');
  const eaveMask = evaluateKernel(src, 'ashfoxWetSkyMask', [2 / 7, 1.0, 0.02]) as number;
  const openMask = evaluateKernel(src, 'ashfoxWetSkyMask', [1.0, 1.0, 0.02]) as number;
  assert.ok(eaveMask > 0 && eaveMask < openMask, 'eave exposure creates smooth damp gradient');
  assert.equal(openMask, 1);

  const puddleDry = evaluateKernel(src, 'ashfoxWetPuddleMask', [0.0, 0.85, 0.9, 1.0]) as number;
  const puddleWall = evaluateKernel(src, 'ashfoxWetPuddleMask', [1.0, 0.85, 0.9, 0.0]) as number;
  const puddleFlat = evaluateKernel(src, 'ashfoxWetPuddleMask', [1.0, 0.85, 0.9, 1.0]) as number;
  assert.equal(puddleDry, 0);
  assert.equal(puddleWall, 0, 'vertical walls never pool puddles');
  assert.ok(puddleFlat > 0.9, 'flat open cavities pool puddles');
}

// 3. 3-engine byte-for-byte shader-core/wetness parity & runtime API surface.
{
  const WET_SHADERS = [
    ['packages/library/sdk/three/adapters/v185/shaders/worldAerial.glsl', 'glsl'],
    ['packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl', 'glsl'],
    ['packages/library/sdk/godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader', 'gdshader'],
    ['packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_scatter.gdshader', 'gdshader'],
    ['packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_foliage.gdshader', 'gdshader'],
    ['packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader', 'gdshader'],
    ['packages/library/sdk/godot/adapters/v4/shaders/ashfox_crowd_skin.gdshader', 'gdshader'],
    ['packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldTerrainArray.shader', 'hlsl'],
    ['packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldFoliageMask.shader', 'hlsl'],
    ['packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldLeafBlock.shader', 'hlsl'],
    ['packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader', 'hlsl'],
    ['packages/library/sdk/unity/adapters/v6/shaders/AshfoxCrowdSkin.shader', 'hlsl'],
  ] as const;

  for (const [rel, dialect] of WET_SHADERS) {
    const src = readRepo(rel)
      .replace('            // @ashfox:water-kernels', () =>
        readRepo('packages/library/sdk/unity/adapters/v6/shaders/WaterKernels.hlsl'),
      )
      .replace('// @ashfox:terrain-lit', () =>
        readRepo('packages/library/sdk/unity/adapters/v6/shaders/TerrainLit.hlsl'),
      )
      .replace('// @ashfox:fragment', () =>
        readRepo('packages/library/sdk/godot/adapters/v4/shaders/water_fragment.glsl'),
      );
    assert.match(src, /\/\/ @ashfox:generated-start wetness\n/, `${rel} embeds wetness`);
    assert.equal(
      spliceGeneratedBlocks(src, (module) =>
        emitShaderCore(module, CORE_SOURCES.get(module)!, dialect),
      ),
      src,
      `${rel} generated wetness block is byte-identical to shader-core`,
    );
    const authored = src.replace(
      /\/\/ @ashfox:generated-start (\w+)[\s\S]*?\/\/ @ashfox:generated-end \1/g,
      '',
    );
    assert.match(authored, /\bashfoxWetSkyMask\(/, `${rel} consumes ashfoxWetSkyMask`);
  }

  const sdks = generateAllRuntimeSdks(['world.demo']);
  const byName = (list: readonly { fileName: string; content: string }[], name: string) =>
    list.find((f) => f.fileName === name)!.content;
  const [threeTs, gdRuntime, csRuntime] = [
    byName(sdks.three, 'ashfox-three.ts'),
    byName(sdks.godot, 'ashfox_runtime.gd'),
    byName(sdks.unity, 'AshfoxRuntime.cs'),
  ];
  assert.ok(/\bsetWetness\(/.test(threeTs) && /\bgetWetness\b/.test(threeTs));
  assert.ok(/\bfunc set_wetness\(/.test(gdRuntime) && /\bfunc get_wetness\(/.test(gdRuntime));
  assert.ok(
    /\bpublic AshfoxWetnessState SetWetness\(/.test(csRuntime) &&
      /\bpublic AshfoxWetnessState GetWetness\(/.test(csRuntime),
  );
}

console.log('sdkwetness: canonical wetness physics, GLSL kernels & 3-engine shader parity ok');
