import { DEFAULT_ASHFOX_SETTINGS, formatShaderFloat } from '../../src/settings';
import { WETNESS_TUNING } from '../../../library/sdk/spec/wetness';
import { waterPresets } from '../support/defaults';
import assert from 'node:assert/strict';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { generateAllRuntimeSdks } from '../../src';
import {
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreModule,
} from '../../../../packages/library/sdk/shader-core/emit';
import { WORLD_WATER_TUNING } from '../../../../packages/library/sdk/spec';
import { testWorldWater } from '../support/look';
import { createAshfoxWaterMaterial } from '../../../../packages/library/sdk/three/adapters/v185';

// #361: write-once water optics adopted by Three.js, Godot 4 and Unity 6 water shaders.
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const coreSource = (module: ShaderCoreModule): string =>
  readRepo(`packages/library/sdk/shader-core/${module}.core.glsl`);

const WATER_SHADERS = [
  ['packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl', 'glsl'],
  ['packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader', 'gdshader'],
  ['packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader', 'hlsl'],
] as const;

const LEGACY_CYAN_LITERALS: readonly RegExp[] = [
  /0\.10, 0\.46, 0\.44/,
  /0\.06, 0\.44, 0\.50/,
  /0\.025, 0\.14, 0\.18/,
  /0\.014, 0\.092, 0\.235/,
  /0\.08, 0\.62, 0\.66/,
  /0\.16, 0\.42, 0\.46/,
  /0\.065, 0\.16, 0\.16/,
  /0\.045, 0\.11, 0\.105/,
  /0\.06, 0\.19, 0\.22/,
  /0\.14, 0\.48, 0\.40/,
  /0\.015, 0\.085, 0\.19/,
  /0\.65, 0\.82, 0\.92/,
];

const KERNEL_CALLS = [
  'softShoulderCap',
  'ashfoxWaterReflectionAccess',
  'ashfoxSunIrradiance',
  'ashfoxWaterSss',
  'ashfoxSchlickFresnel',
  'ashfoxWaterComposite',
  'ashfoxGgxToksvigSpec',
  'ashfoxValueNoise',
];
const OPTICAL_CALLS = [
  'ashfoxWaterSkyFallback',
  'waterOpticalDepths',
  'waterBedCausticLight',
  'waterUnderwaterRays',
  'ashfoxWaterSunCaustics',
  'ashfoxWaterTransmittance',
  'ashfoxWaterRefractOffset',
];
const RESOLVED_CALLS = [
  'ashfoxWaterSingleScatter',
  'ashfoxWaterFoam',
  'ashfoxWaterSurfaceAlpha',
  'ashfoxWaterCompositeAlpha',
];
const ENGINE_KERNEL_CALLS: Record<(typeof WATER_SHADERS)[number][1], readonly string[]> = {
  glsl: RESOLVED_CALLS,
  gdshader: RESOLVED_CALLS,
  hlsl: [...RESOLVED_CALLS, 'ashfoxWaterSceneComposite'],
};

// Evaluate the actual fade statements with fixed above- and below-water endpoints.
const checkWaterFade = (source: string, rel: string): void => {
  const glsl = source.replaceAll('lerp(', 'mix(').replaceAll('i.vAshfoxAerial', 'vAshfoxAerial');
  assert.equal(
    glsl.match(/\bmix\s*\(\s*col\s*,\s*vAshfoxAerial\.rgb\b/g)?.length,
    1,
    `${rel} must apply aerial haze exactly once`,
  );
  const fade =
    /(col = mix\(col, vAshfoxAerial\.rgb, vAshfoxAerial\.a\);)\s+(if \((\w+) > 0\.0\) \{)[^{}]+?(col = mix\(col, uwFinal, \3\);)[^{}]*(\})(?!\s*else\b)/.exec(
      glsl,
    );
  assert.ok(fade, 'aerial perspective precedes the underwater blend');
  const kernel = `vec3 fade(vec3 col, vec4 vAshfoxAerial, vec3 uwFinal, float ${fade[3]}) {
    ${fade[1]}
    ${fade[2]} ${fade[4]} ${fade[5]}
    return col;
  }`;
  for (const haze of [0.25, 0.96]) {
    for (let i = 0; i <= 100; i++) {
      const factor = i / 10000;
      const color = evaluateKernel(kernel, 'fade', [[0, 0, 0], [1, 1, 1, haze], [0, 0, 0], factor]);
      assert.deepEqual(color, Array(3).fill(haze * (1 - factor)));
    }
  }
};

{
  const optics = coreSource('waterOptics');
  const reflection = (sky: number) =>
    evaluateKernel(optics, 'ashfoxWaterReflectionAccess', [sky]) as number;
  assert.equal(reflection(0.25), 0);
  assert.ok(reflection(0.2501) - reflection(0.2499) < 0.000004);
  assert.ok(Math.abs(reflection(0.3) - 0.5) < 1e-10);
  assert.equal(reflection(0.35), 1);
  let previous = 0;
  for (let i = 0; i <= 1000; i++) {
    const current = reflection(i / 1000);
    assert.ok(current >= previous && current <= 1);
    previous = current;
  }
  const cap = (rgb: number[]) => evaluateKernel(optics, 'softShoulderCap', [rgb, 1.78]);
  assert.deepEqual(cap([0.1, 0.2, 0.3]), [0.1, 0.2, 0.3]);
  const bright = cap([1.78, 1.78, 1.78]);
  assert.ok(Array.isArray(bright) && bright.every((v) => Math.abs(v - 1.28) < 1e-10));
}

// 1. Byte-for-byte generated noise + waterOptics + waterSurface blocks and kernel consumption in all three engines.
for (const [rel, dialect] of WATER_SHADERS) {
  const src = readRepo(rel)
    .replace('            // @ashfox:water-kernels', () =>
      readRepo('packages/library/sdk/unity/adapters/v6/shaders/WaterKernels.hlsl'),
    )
    .replace('// @ashfox:fragment', () =>
      readRepo('packages/library/sdk/godot/adapters/v4/shaders/water_fragment.glsl'),
    );
  const modules: ShaderCoreModule[] = ['noise', 'waterOptics', 'waterSurface'];
  for (const module of modules) {
    assert.match(src, new RegExp(`// @ashfox:generated-start ${module}\\n`), `${rel} ${module}`);
    assert.ok(
      src.includes(emitShaderCore(module, coreSource(module), dialect).split('\n')[0]!),
      `${rel} ${module} is emitted in ${dialect}`,
    );
  }
  assert.equal(
    spliceGeneratedBlocks(src, (module) => emitShaderCore(module, coreSource(module), dialect)),
    src,
    `${rel} generated blocks are byte-identical to shader-core`,
  );
  const authored = src.replace(
    /\/\/ @ashfox:generated-start (\w+)[\s\S]*?\/\/ @ashfox:generated-end \1/g,
    '',
  );
  checkWaterFade(authored, rel);
  assert.doesNotMatch(src, /\bashfoxSoftShoulderCap\b/);
  assert.doesNotMatch(
    authored,
    /\b(?:vec[23]|float[23]?) (?:softShoulderCap|waterOpticalDepths|waterBedCausticLight|waterUnderwaterRays|ashfoxWaterSkyFallback|ashfoxWaterReflectionAccess)\(/,
  );
  assert.doesNotMatch(authored, /\bsampleSkyFallback\b/);
  assert.match(authored, /float reflAccess = ashfoxWaterReflectionAccess\(\w+\);/);
  for (const call of [...KERNEL_CALLS, ...OPTICAL_CALLS, ...ENGINE_KERNEL_CALLS[dialect]]) {
    assert.match(authored, new RegExp(`\\b${call}\\(`), `${rel} consumes ${call}`);
  }
  assert.doesNotMatch(src, /\bashfoxWaterCaustics\b|waterCausticsV1/);
  for (const literal of LEGACY_CYAN_LITERALS) {
    assert.doesNotMatch(src, literal, `${rel} keeps no legacy cyan literal ${literal.source}`);
  }
  assert.doesNotMatch(
    authored,
    /\b(hash21|vNoise|value_noise|valueNoise|causticPattern|caustic_pattern)\(/,
  );
  assert.doesNotMatch(
    authored,
    /shallow_?[cC]ol\b|deep_?[cC]ol\b/,
    `${rel} has no shallow/deep cyan`,
  );
}

// 2. Three.js removes the 0.38 alpha floor, 0.72 Fresnel cap, night glow floor and Blinn-Phong.
{
  const frag = readRepo('packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl');
  assert.doesNotMatch(frag, /0\.38, 0\.97/);
  assert.doesNotMatch(frag, /fresnel \* 0\.72/);
  assert.doesNotMatch(frag, /0\.02, 0\.94\)/);
  assert.doesNotMatch(frag, /, 0\.05\);\s*\n\s*float caustics/);
  assert.doesNotMatch(frag, /glossBroad|specSparkle|pow\(max\(dot\(N, H\)/);
  assert.match(frag, /ashfoxWaterSurfaceAlpha\(transmit, reflWeight, ASHFOX_WATER_MIN_ALPHA\)/);
  assert.match(frag, /ashfoxSchlickFresnel\(dot\(N, V\), ASHFOX_FRESNEL_F0, ASHFOX_FRESNEL_MAX\)/);
  assert.match(
    frag,
    /body \+= waterBedCausticLight\(rawCaustics, sunIrrad, extinction, viewPathM\)/,
  );
  assert.match(frag, /ashfoxWaterSss\(V, L, sunIrrad, uWaterSssTint,/);
  assert.match(frag, /vec3 sunIrrad = ashfoxSunIrradiance\(uSunColor, L\.y\) \* skyAccess;/);
}

// 3. Std water presets SSOT: presets, Fresnel/alpha bounds, tuning parity, restrained grade.
{
  const waterLib = testWorldWater('sdkwateroptics.ashfox');
  assert.deepEqual(Object.keys(waterLib.presets).sort(), [...waterPresets].sort());
  for (const id of ['alpine_stream', 'coastal_shallow', 'deep_ocean', 'temperate_river'] as const) {
    const preset = waterLib.presets[id];
    assert.equal(preset.fresnelMax, WORLD_WATER_TUNING.fresnelMax);
    assert.equal(preset.minSurfaceAlpha, WORLD_WATER_TUNING.minSurfaceAlpha);
    assert.equal(preset.toksvigDistMeters, WORLD_WATER_TUNING.toksvigDistMeters);
    assert.equal(preset.toksvigRoughnessGain, WORLD_WATER_TUNING.toksvigRoughnessGain);
    const [r, g, b] = preset.scatterAlbedo;
    assert.ok(
      Math.max(r, g, b) - Math.min(r, g, b) < 0.05,
      `${preset.preset} scatter is desaturated`,
    );
  }
  assert.equal(WORLD_WATER_TUNING.fresnelF0, 0.02);
  assert.equal(WORLD_WATER_TUNING.fresnelMax, 0.96);
  assert.equal(WORLD_WATER_TUNING.minSurfaceAlpha, 0.06);
  assert.deepEqual(
    WORLD_WATER_TUNING.extinctionPerMeter,
    waterLib.presets.temperate_river.extinctionPerMeter,
  );
  assert.deepEqual(
    WORLD_WATER_TUNING.marineExtinctionPerMeter,
    waterLib.presets.deep_ocean.extinctionPerMeter,
  );
}

// 4. Three.js optical override uniforms default to the tuning and accept ResolvedWater overrides.
{
  const waterLib = testWorldWater('sdkwateroptics.ashfox');
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial());
  const defaults = createAshfoxWaterMaterial(new Set([mesh]));
  const rgb = (name: string, mat = defaults) =>
    (mat.uniforms[name]!.value as THREE.Vector3).toArray();
  assert.deepEqual(rgb('uWaterShallowCol'), [...WORLD_WATER_TUNING.shallowScatter]);
  assert.deepEqual(rgb('uWaterDeepCol'), [...WORLD_WATER_TUNING.deepScatter]);
  assert.deepEqual(rgb('uWaterAbsorbCoeff'), [...WORLD_WATER_TUNING.extinctionPerMeter]);
  assert.deepEqual(rgb('uWaterSssTint'), [...WORLD_WATER_TUNING.sssTint]);
  assert.match(defaults.fragmentShader, /#define ASHFOX_WATER_MIN_ALPHA 0\.06\n/);
  assert.match(defaults.fragmentShader, /#define ASHFOX_FRESNEL_MAX 0\.96\n/);
  const alpine = {
    id: 'river_0',
    kind: 'stream' as const,
    ...waterLib.presets.alpine_stream,
    godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
    underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
  };
  const overridden = createAshfoxWaterMaterial(new Set([mesh]), undefined, {
    resolved: alpine,
  });
  assert.deepEqual(rgb('uWaterAbsorbCoeff', overridden), [...alpine.extinctionPerMeter]);
  assert.deepEqual(rgb('uWaterShallowCol', overridden), [...alpine.scatterAlbedo]);
  assert.deepEqual(rgb('uWaterDeepCol', overridden), [...WORLD_WATER_TUNING.deepScatter]);
}

// 5. Generated Godot/Unity water shaders carry the spec optical defines.
{
  const sdks = generateAllRuntimeSdks(['world.demo']);
  const gd = sdks.godot.find((f) => f.fileName === 'ashfox_world_water.gdshader')!.content;
  const cs = sdks.unity.find((f) => f.fileName === 'AshfoxWorldWater.shader')!.content;
  for (const [shader, count, prefix, lo, hi] of [
    [gd, 62, 'WATER_', 'LO', 'HI'],
    [cs, 51, '', 'MIN', 'MAX'],
  ] as const) {
    const defines = new Map<string, string>();
    for (const [, key, value] of shader.matchAll(/#define ASHFOX_(\w+) ([^\n]+)/g)) {
      assert.ok(!defines.has(key!), key);
      defines.set(key!, value!);
    }
    assert.equal(defines.size, count);
    assert.doesNotMatch(shader, /@ashfox:tuning/);
    const symbols = new Set(defines.keys());
    for (const [, key] of shader.matchAll(/const float ASHFOX_(\w+) =/g)) {
      assert.ok(!symbols.has(key!), key);
      symbols.add(key!);
    }
    for (const [, key] of shader.matchAll(/\bASHFOX_(\w+)\b/g)) assert.ok(symbols.has(key!), key);
    const cos = WORLD_WATER_TUNING.snellCritCos;
    assert.equal(defines.get(prefix + 'SNELL_CRIT_' + lo), formatShaderFloat(cos - 0.05));
    assert.equal(defines.get(prefix + 'SNELL_CRIT_' + hi), formatShaderFloat(cos + 0.05));
    assert.equal(defines.get('WET_RIPPLE_SPEED'), formatShaderFloat(WETNESS_TUNING.rippleSpeed));
    if (shader === gd)
      assert.equal(
        defines.get('WATER_FLOW_SPEED'),
        DEFAULT_ASHFOX_SETTINGS.water.flowSpeed.toFixed(2),
      );
  }
  const triple = (rgb: readonly number[]) =>
    rgb.map((v) => String(v).replace(/\./g, '\\.')).join(', ');
  assert.match(gd, /#define ASHFOX_WATER_MIN_ALPHA 0\.06\n/);
  assert.match(gd, /#define ASHFOX_WATER_FRESNEL_MAX 0\.96\n/);
  assert.match(
    gd,
    new RegExp(
      `#define ASHFOX_WATER_EXTINCTION ${triple(WORLD_WATER_TUNING.extinctionPerMeter)}\\n`,
    ),
  );
  assert.match(cs, /#define ASHFOX_WATER_MIN_ALPHA 0\.06\n/);
  assert.match(cs, /#define ASHFOX_FRESNEL_MAX 0\.96\n/);
  assert.match(
    cs,
    new RegExp(
      `#define ASHFOX_WATER_SHALLOW_SCATTER_RGB ${triple(WORLD_WATER_TUNING.shallowScatter)}\\n`,
    ),
  );
  assert.match(cs, /_ScatterAlbedo/);
}

// 6. Final composite call sites (#499): every engine composites through the shared kernel, so the
// refracted body's RGB Beer-Lambert is written opaque once instead of being re-blended over the
// undisplaced framebuffer, and Godot/Unity feed raw N.V to the shared Schlick (no grazing floor).
{
  const authoredOf = (rel: string) =>
    readRepo(rel).replace(
      /\/\/ @ashfox:generated-start (\w+)[\s\S]*?\/\/ @ashfox:generated-end \1/g,
      '',
    );
  const three = authoredOf('packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl');
  assert.match(
    three,
    /body = ashfoxBeerLambertBody\(texture2D\(uSceneColorMap, safeRefrUv\)\.rgb, inScatter, transmit\);/,
  );
  assert.match(
    three,
    /vec3 col = ashfoxWaterComposite\(body, refl, transmit, reflWeight, surfaceAlpha, uHasSceneDepth\);/,
  );
  assert.match(
    three,
    /float alpha = ashfoxWaterCompositeAlpha\([^;]*cascadeSheetAlpha, fallMask\), uHasSceneDepth\);/,
  );
  assert.doesNotMatch(three, /mix\(body, refl, reflWeight\)/);

  const gd = generateAllRuntimeSdks(['world.demo']).godot.find(
    (file) => file.fileName === 'ashfox_world_water.gdshader',
  )!.content;
  assert.match(gd, /const float ASHFOX_WATER_HAS_SCENE_COLOR = 1\.0;/);
  assert.match(
    gd,
    /vec3 body = ashfoxBeerLambertBody\(texture\(screen_texture, safeRefrUv\)\.rgb, inScatter, transmit\);/,
  );
  assert.match(
    gd,
    /vec3 col = ashfoxWaterComposite\(body, refl, transmit, reflWeight, surfaceAlpha, ASHFOX_WATER_HAS_SCENE_COLOR\);/,
  );
  assert.match(
    gd,
    /float alpha = ashfoxWaterCompositeAlpha\([^;]*fallMask\), ASHFOX_WATER_HAS_SCENE_COLOR\);/,
  );
  assert.match(gd, /ashfoxSchlickFresnel\(dot\(N, V\), fresnel_f0, fresnel_max\)/);
  assert.equal(gd.match(/texture\(depth_texture,/g)?.length, 1);
  assert.equal(gd.match(/sceneViewPosition\(\w+, INV_PROJECTION_MATRIX\)/g)?.length, 2);
  assert.match(gd, /validRefr = -refrView\.z >= vViewZ - 0\.015;/);
  assert.match(gd, /safeRefrUv = validRefr \? refrUv : SCREEN_UV;/);
  assert.match(gd, /bedView = validRefr \? refrView : centerView;/);
  assert.equal(gd.match(/texture(?:Lod)?\(screen_texture, SCREEN_UV/g)?.length, 1);
  assert.match(
    gd,
    /if \(alpha < 0\.999\) \{\s+col = ashfoxWaterSceneComposite\(col, textureLod\(screen_texture, SCREEN_UV, 0\.0\)\.rgb, alpha\);/,
  );
  assert.doesNotMatch(gd, /waterCausticsV1|rapids_foam/);

  const unity = authoredOf(
    'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader',
  );
  assert.match(unity, /_HasOpaqueTex \("Use Camera Opaque Color", Float\) = 0/);
  assert.match(unity, /safeRefrUv = validRefr \? refrUv : screenUv;/);
  assert.match(
    unity,
    /float3 sceneBed = hasSceneColor > 0\.5 \? ashfoxWaterSceneSample\(safeRefrUv, sceneSource\) : inScatter;\s*float3 sceneBehind = hasSceneColor > 0\.5 \? ashfoxWaterSceneSample\(screenUv, sceneSource\) : sceneBed;\s*float3 body = ashfoxBeerLambertBody\(sceneBed, inScatter, transmit\);/,
  );
  assert.match(
    unity,
    /float3 col = ashfoxWaterComposite\(body, reflCol, transmit, reflWeight, surfaceAlpha, hasSceneColor\);/,
  );
  assert.match(unity, /return ashfoxWaterSceneComposite\(col, sceneBehind, alpha\);/);
  // Hard cut: no framebuffer multiply/add passes, destination weight or scalar straight alpha.
  assert.doesNotMatch(
    unity,
    /dstTransmit|FramebufferTransmit|SRPDefaultUnlit|ZWrite Off|Cull Back/,
  );
  assert.doesNotMatch(unity, /^\s*Blend (?!Off\b)/m, 'water blending is disabled');
  assert.match(unity, /ashfoxSchlickFresnel\(dot\(N, V\), _FresnelF0, _FresnelMax\)/);
  assert.doesNotMatch(unity, /rapidsFoam|contactFoam|fallFoam/);

  for (const src of [gd, unity]) {
    assert.doesNotMatch(
      src,
      /(?:max|clamp)\(dot\([^;]+?\), 0\.02\)/,
      'no grazing cosine floor before Schlick',
    );
    assert.doesNotMatch(src, /body_?[aA]lpha/, 'no hand-rolled body coverage composite');
  }
}

// Exercise the shipped blocks with the same records and Three material inputs.
{
  const water = testWorldWater('godot-water.ashfox');
  const { godot: files, unity } = generateAllRuntimeSdks(['world.demo']);
  const hlsl = unity
    .find((file) => file.fileName === 'AshfoxWorldWater.shader')!
    .content.replaceAll('((float3)(', '(vec3(')
    .replace(/\bfloat([23])\b/g, 'vec$1')
    .replaceAll('frac(', 'fract(')
    .replaceAll('lerp(', 'mix(');
  const adapter = unity.find((file) => file.fileName === 'AshfoxRuntime.cs')!.content;
  assert.match(adapter, /SetFloat\("_WaterCausticOctaves", _tier\.waterCausticOctaves\)/);
  assert.match(adapter, /SetFloat\("_CloudCoverage", Look\.clouds\.coverage\)/);
  const gd = files.find((file) => file.fileName === 'ashfox_world_water.gdshader')!.content;
  const runtime = files[0]!.content;
  const web = readRepo(WATER_SHADERS[0][0]);
  assert.ok(runtime.includes('ResolvedWater.new(bodies[index])'));
  assert.ok(runtime.includes('rebuilt.water_bodies[s]'));
  assert.ok(runtime.includes('AshfoxWorldWire.WATER.foamStyle[2].find(resolved.foamStyle)'));
  for (const preset of ['alpine_stream', 'deep_ocean', 'temperate_river'] as const) {
    const resolved = {
      id: preset,
      kind: 'stream' as const,
      ...water.presets[preset],
      godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
      underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
    };
    const material = createAshfoxWaterMaterial(new Set(), undefined, { resolved });
    const bindings = new Map(
      [...runtime.matchAll(/"(\w+)": resolved\.(\w+)/g)].map((m) => [m[1], m[2]]),
    );
    const value = (uniform: string) =>
      resolved[bindings.get(uniform)! as keyof typeof resolved] as GlslValue;
    const csBindings = new Map(
      [...adapter.matchAll(/m\.Set(?:Float|Vector)\("(_\w+)", (?:Rgb\()?resolved\.(\w+)/g)].map(
        (m) => [m[1], m[2]],
      ),
    );
    const csValue = (name: string) =>
      resolved[csBindings.get(name)! as keyof typeof resolved] as GlslValue;
    const compare = (
      name: string,
      inputs: readonly GlslValue[],
      reference: readonly GlslValue[],
      unityInputs: readonly GlslValue[],
    ) => {
      const expected = [evaluateKernel(web, name, reference)].flat();
      for (const [engine, actual] of [
        ['godot', [evaluateKernel(gd, name, inputs)].flat()],
        ['unity', [evaluateKernel(hlsl, name, unityInputs)].flat()],
      ] as const) {
        assert.equal(actual.length, expected.length);
        actual.forEach((v, i) =>
          assert.ok(Math.abs(v - expected[i]!) <= 1e-4, engine + ' ' + name + ' ' + preset),
        );
      }
    };
    for (const depth of [0, 0.12, 2.5]) {
      for (const key of ['uWaterAbsorbCoeff', 'uWaterShoreAbsorbCoeff']) {
        compare(
          'ashfoxWaterTransmittance',
          [value(key), depth, depth * 0.75],
          [(material.uniforms[key]!.value as THREE.Vector3).toArray(), depth, depth * 0.75],
          [
            csValue(key === 'uWaterAbsorbCoeff' ? '_Extinction' : '_ShoreExtinction'),
            depth,
            depth * 0.75,
          ],
        );
      }
      compare(
        'ashfoxSchlickFresnel',
        [depth, value('fresnel_f0'), value('fresnel_max')],
        [depth, resolved.fresnelF0, resolved.fresnelMax],
        [depth, csValue('_FresnelF0'), csValue('_FresnelMax')],
      );
      compare(
        'ashfoxWaterRefractOffset',
        [[0.6, 1, -0.7], depth, value('refraction'), 24],
        [[0.6, 1, -0.7], depth, material.uniforms.uRefraction!.value, 24],
        [[0.6, 1, -0.7], depth, csValue('_Refraction'), 24],
      );
      const foam = [depth, [0.2, 0.37], 1.5, 0.75, material.uniforms.uFoamStyle!.value];
      compare(
        'ashfoxWaterFoam',
        [...foam, value('foam_strength'), value('uFoamBandWidthM'), value('uFoamPersistenceS')],
        [...foam, resolved.foamStrength, resolved.foamBandWidthM, resolved.foamPersistenceS],
        [...foam, csValue('_FoamStrength'), csValue('_FoamBand'), csValue('_FoamPersistence')],
      );
      for (const octaves of [1, 2]) {
        const caustics = [[1, -depth, 2], 0, [0, 1, 0], 2];
        compare(
          'ashfoxWaterSunCausticsOctaves',
          [...caustics, value('caustics_strength'), value('uWaterAbsorbCoeff'), octaves],
          [...caustics, resolved.causticStrength, resolved.extinctionPerMeter, octaves],
          [...caustics, csValue('_CausticsStrength'), csValue('_Extinction'), octaves],
        );
      }
    }
    material.dispose();
  }
}
