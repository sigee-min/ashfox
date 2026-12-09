import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { generateAllRuntimeSdks, type SdkManifestInput } from '../../src';
import {
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreModule,
} from '../../../../library/sdk/shader-core/emit';
import {
  WATER_OPTICAL_PRESETS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
} from '../../../../library/sdk/spec';
import { createAshfoxWaterMaterial } from '../../../../library/sdk/three/v185/worldWater';
import { SDK_DEFAULT_WATER_TUNING } from '../../../../library/sdk/three/v185/tuning';

// #361: write-once water optics adopted by Three.js, Godot 4 and Unity 6 water shaders.
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const coreSource = (module: ShaderCoreModule): string =>
  readRepo(`library/sdk/shader-core/${module}.core.glsl`);

const WATER_SHADERS = [
  ['library/sdk/three/v185/shaders/worldWater.frag.glsl', 'glsl'],
  ['library/sdk/godot/v4/shaders/ashfox_world_water.gdshader', 'gdshader'],
  ['library/sdk/unity/v6/shaders/AshfoxWorldWater.shader', 'hlsl'],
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
  'ashfoxSunIrradiance',
  'ashfoxWaterIrradiance',
  'ashfoxWaterExtinction',
  'ashfoxBeerLambert',
  'ashfoxWaterInScatter',
  'ashfoxWaterCaustics',
  'ashfoxWaterSss',
  'ashfoxSchlickFresnel',
  'ashfoxWaterSurfaceAlpha',
  'ashfoxWaterComposite',
  'ashfoxWaterCompositeAlpha',
  'ashfoxGgxToksvigSpec',
  'ashfoxValueNoise',
];

// 1. Byte-for-byte generated noise + waterOptics blocks and kernel consumption in all three engines.
for (const [rel, dialect] of WATER_SHADERS) {
  const src = readRepo(rel);
  for (const module of ['noise', 'waterOptics'] as const) {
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
  for (const call of KERNEL_CALLS) {
    assert.match(authored, new RegExp(`\\b${call}\\(`), `${rel} consumes ${call}`);
  }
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
  const frag = readRepo('library/sdk/three/v185/shaders/worldWater.frag.glsl');
  assert.doesNotMatch(frag, /0\.38, 0\.97/);
  assert.doesNotMatch(frag, /fresnel \* 0\.72/);
  assert.doesNotMatch(frag, /0\.02, 0\.94\)/);
  assert.doesNotMatch(frag, /, 0\.05\);\s*\n\s*float caustics/);
  assert.doesNotMatch(frag, /glossBroad|specSparkle|pow\(max\(dot\(N, H\)/);
  assert.match(frag, /ashfoxWaterSurfaceAlpha\(transmit, reflWeight, ASHFOX_WATER_MIN_ALPHA\)/);
  assert.match(frag, /ashfoxSchlickFresnel\(dot\(N, V\), ASHFOX_FRESNEL_F0, ASHFOX_FRESNEL_MAX\)/);
  assert.match(frag, /body \+= sunIrrad \* transmit \* caustics;/);
  assert.match(frag, /ashfoxWaterSss\(V, L, sunIrrad, uWaterSssTint,/);
  assert.match(frag, /vec3 sunIrrad = ashfoxSunIrradiance\(uSunColor, L\.y\) \* skyAccess;/);
}

// 3. Spec SSOT: presets, Fresnel/alpha bounds, tuning derived from presets, restrained grade.
{
  assert.deepEqual(Object.keys(WATER_OPTICAL_PRESETS).sort(), [
    'alpine_stream',
    'coastal_shallow',
    'deep_ocean',
    'temperate_river',
  ]);
  for (const preset of Object.values(WATER_OPTICAL_PRESETS)) {
    assert.equal(preset.fresnelMax, WORLD_WATER_TUNING.fresnelMax);
    assert.equal(preset.minSurfaceAlpha, WORLD_WATER_TUNING.minSurfaceAlpha);
    assert.equal(preset.toksvigDistMeters, WORLD_WATER_TUNING.toksvigDistMeters);
    assert.equal(preset.toksvigRoughnessGain, WORLD_WATER_TUNING.toksvigRoughnessGain);
    const [r, g, b] = preset.scatterAlbedo;
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 0.05, `${preset.id} scatter is desaturated`);
  }
  assert.equal(WORLD_WATER_TUNING.fresnelF0, 0.02);
  assert.equal(WORLD_WATER_TUNING.fresnelMax, 0.96);
  assert.equal(WORLD_WATER_TUNING.minSurfaceAlpha, 0.06);
  assert.equal(
    WORLD_WATER_TUNING.extinctionPerMeter,
    WATER_OPTICAL_PRESETS.temperate_river.extinctionPerMeter,
  );
  assert.equal(
    WORLD_WATER_TUNING.marineExtinctionPerMeter,
    WATER_OPTICAL_PRESETS.deep_ocean.extinctionPerMeter,
  );
  assert.equal(WORLD_ATMO_TUNING.gradeVibrance, 0.08);
}

// 4. Three.js optical override uniforms default to the tuning and accept preset overrides.
{
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial());
  const defaults = createAshfoxWaterMaterial(new Set([mesh]));
  const rgb = (name: string, mat = defaults) =>
    (mat.uniforms[name]!.value as THREE.Vector3).toArray();
  assert.deepEqual(rgb('uWaterShallowCol'), [...SDK_DEFAULT_WATER_TUNING.shallowScatter]);
  assert.deepEqual(rgb('uWaterDeepCol'), [...SDK_DEFAULT_WATER_TUNING.deepScatter]);
  assert.deepEqual(rgb('uWaterAbsorbCoeff'), [...SDK_DEFAULT_WATER_TUNING.extinctionPerMeter]);
  assert.deepEqual(rgb('uWaterSssTint'), [...SDK_DEFAULT_WATER_TUNING.sssTint]);
  assert.match(defaults.fragmentShader, /#define ASHFOX_WATER_MIN_ALPHA 0\.06\n/);
  assert.match(defaults.fragmentShader, /#define ASHFOX_FRESNEL_MAX 0\.96\n/);
  const alpine = WATER_OPTICAL_PRESETS.alpine_stream;
  const overridden = createAshfoxWaterMaterial(new Set([mesh]), undefined, {
    optics: {
      absorbCoeff: alpine.extinctionPerMeter,
      shallowCol: alpine.scatterAlbedo,
    },
  });
  assert.deepEqual(rgb('uWaterAbsorbCoeff', overridden), [...alpine.extinctionPerMeter]);
  assert.deepEqual(rgb('uWaterShallowCol', overridden), [...alpine.scatterAlbedo]);
  assert.deepEqual(rgb('uWaterDeepCol', overridden), [...SDK_DEFAULT_WATER_TUNING.deepScatter]);
}

// 5. Generated Godot/Unity water shaders carry the spec optical defines.
{
  const manifest: SdkManifestInput = {
    name: 'water_optics',
    assets: [{ id: 'world.demo', kind: 'world', path: 'demo.world.json' }],
  };
  const sdks = generateAllRuntimeSdks(manifest);
  const gd = sdks.godot.find((f) => f.fileName === 'ashfox_world_water.gdshader')!.content;
  const cs = sdks.unity.find((f) => f.fileName === 'AshfoxWorldWater.shader')!.content;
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
  assert.match(cs, /_ShallowColor \("Shallow Scatter Tint", Color\) = \(1, 1, 1, 1\)/);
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
  const three = authoredOf('library/sdk/three/v185/shaders/worldWater.frag.glsl');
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

  const gd = authoredOf('library/sdk/godot/v4/shaders/ashfox_world_water.gdshader');
  assert.match(gd, /const float ASHFOX_WATER_HAS_SCENE_COLOR = 1\.0;/);
  assert.match(gd, /vec3 scene_bg = texture\(screen_texture, safe_refr_uv\)\.rgb;/);
  assert.match(gd, /vec3 body = ashfoxBeerLambertBody\(scene_bg, in_scatter, transmit\);/);
  assert.match(
    gd,
    /vec3 col = ashfoxWaterComposite\(body, refl_col, transmit, refl_weight, surface_alpha, ASHFOX_WATER_HAS_SCENE_COLOR\);/,
  );
  assert.match(
    gd,
    /float alpha = ashfoxWaterCompositeAlpha\([^;]*fall_mask\), ASHFOX_WATER_HAS_SCENE_COLOR\);/,
  );
  assert.match(
    gd,
    /float eff_ndotv = mix\(dot\(n_world, view_dir\), max\(dot\(n_world, view_dir\), 0\.42\), is_vert\);/,
  );

  const unity = authoredOf('library/sdk/unity/v6/shaders/AshfoxWorldWater.shader');
  assert.match(unity, /_HasOpaqueTex \("Use Camera Opaque Color", Float\) = 0/);
  assert.match(unity, /safeRefrUv = validRefr \? refrUv : screenUv;/);
  assert.match(
    unity,
    /body = ashfoxBeerLambertBody\(tex2D\(_CameraOpaqueTexture, safeRefrUv\)\.rgb, inScatter, transmit\);/,
  );
  assert.match(
    unity,
    /float3 col = ashfoxWaterComposite\(body, reflCol, transmit, reflWeight, surfaceAlpha, hasSceneColor\);/,
  );
  assert.match(unity, /float alpha = ashfoxWaterCompositeAlpha\([^;]*fallMask\), hasSceneColor\);/);
  assert.match(unity, /float effNdotV = lerp\(dot\(N, V\), max\(dot\(N, V\), 0\.42\), isVert\);/);

  for (const src of [gd, unity]) {
    assert.doesNotMatch(src, /, 0\.02\)/, 'no grazing cosine floor before Schlick');
    assert.doesNotMatch(src, /body_?[aA]lpha/, 'no hand-rolled body coverage composite');
  }
}

// 7. Unity binds live stage sun and sky to water materials, including ones already bound.
{
  const cs = readRepo('library/sdk/unity/v6/AshfoxRuntime.cs');
  const method = (name: string): string => {
    const head = new RegExp(`\\b(?:public|private)[^\\n(]*\\b${name}\\([^)]*\\)\\s*\\{`).exec(cs);
    assert.ok(head, `${name} declared`);
    let depth = 1;
    let end = head.index + head[0].length;
    for (; depth > 0; end += 1) depth += cs[end] === '{' ? 1 : cs[end] === '}' ? -1 : 0;
    return cs.slice(head.index, end);
  };
  const stage = method('ApplyAtmosphereStage');
  assert.match(
    stage,
    /_waterSunDir = sunDir; _waterSunColor = sunCol \* \(0\.2f \+ 0\.8f \* daylight\); _waterSkyColor = zenith; _waterHorizonColor = horizon;\s*PushWaterAtmosphere\(\);/,
    'stage changes push sun/sky to water',
  );
  const push = method('PushWaterAtmosphere');
  assert.match(push, /ApplyWaterAtmosphere\(_waterMaterial\);/);
  assert.match(push, /for \(int i = _waterMaterials\.Count - 1;[\s\S]*ApplyWaterAtmosphere\(m\);/);
  const apply = method('ApplyWaterAtmosphere');
  for (const [prop, field, setter] of [
    ['_SunDir', '_waterSunDir', 'SetVector'],
    ['_SunColor', '_waterSunColor', 'SetColor'],
    ['_SkyColor', '_waterSkyColor', 'SetColor'],
    ['_HorizonColor', '_waterHorizonColor', 'SetColor'],
  ] as const) {
    assert.match(apply, new RegExp(`m\\.${setter}\\("${prop}", ${field}\\)`), `${prop} bound`);
  }
  assert.match(
    apply,
    /m\.SetFloat\("_HasOpaqueTex", RenderPipelineFlag\("supportsCameraOpaqueTexture"\)\)/,
  );
  assert.match(
    apply,
    /m\.SetFloat\("_HasDepthTex", RenderPipelineFlag\("supportsCameraDepthTexture"\)\)/,
  );
  assert.match(
    method('ApplyWaterMaterialCached'),
    /_waterMaterials\.Add\(mat\);\s*ApplyWaterAtmosphere\(mat\);/,
    'late-bound water material receives the current stage',
  );
  assert.match(
    cs,
    /_waterMatSet\.Add\(r\.sharedMaterial\)\) \{ _waterMaterials\.Add\(r\.sharedMaterial\); ApplyWaterAtmosphere\(r\.sharedMaterial\); \}/,
    'scene-discovered water materials receive the current stage',
  );
  const shader = readRepo('library/sdk/unity/v6/shaders/AshfoxWorldWater.shader');
  for (const prop of ['_SunDir', '_SunColor', '_SkyColor', '_HorizonColor']) {
    assert.match(shader, new RegExp(`float4 ${prop};`), `${prop} is a per-material property`);
  }
}
