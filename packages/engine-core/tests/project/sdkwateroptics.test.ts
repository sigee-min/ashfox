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
import { evaluateKernel, type GlslValue } from '../support/glslkernel';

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
  'ashfoxWaterComposite',
  'ashfoxGgxToksvigSpec',
  'ashfoxValueNoise',
];
// Straight-alpha engines blend coverage; Unity composites `dst * transmit + radiance` in two passes.
const STRAIGHT_ALPHA_CALLS = ['ashfoxWaterSurfaceAlpha', 'ashfoxWaterCompositeAlpha'];
const ENGINE_KERNEL_CALLS: Record<(typeof WATER_SHADERS)[number][1], readonly string[]> = {
  glsl: STRAIGHT_ALPHA_CALLS,
  gdshader: STRAIGHT_ALPHA_CALLS,
  hlsl: ['ashfoxWaterFramebufferTransmit'],
};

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
  for (const call of [...KERNEL_CALLS, ...ENGINE_KERNEL_CALLS[dialect]]) {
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
    /float3 sceneBed = hasSceneColor > 0\.5 \? tex2D\(_CameraOpaqueTexture, safeRefrUv\)\.rgb : float3\(0\.0, 0\.0, 0\.0\);\s*float3 body = ashfoxBeerLambertBody\(sceneBed, inScatter, transmit\);/,
  );
  assert.match(
    unity,
    /float3 col = ashfoxWaterComposite\(body, reflCol, transmit, reflWeight, 1\.0, 1\.0\);\s*float3 dstTransmit = ashfoxWaterFramebufferTransmit\(transmit, reflWeight, hasSceneColor\);/,
  );
  // Every framebuffer-covering layer scales the destination weight with the radiance it replaces.
  assert.match(
    unity,
    /col = lerp\(col, float3\(ASHFOX_FOAM_RGB\), foamCover\);\s*dstTransmit \*= 1\.0 - foamCover;/,
  );
  assert.match(
    unity,
    /col = lerp\(col, uwFinal, _UnderwaterFactor\);\s*dstTransmit \*= 1\.0 - _UnderwaterFactor;/,
  );
  assert.match(
    unity,
    /col = lerp\(col, i\.vAshfoxAerial\.rgb, i\.vAshfoxAerial\.a\);\s*dstTransmit \*= 1\.0 - i\.vAshfoxAerial\.a;/,
  );
  assert.match(
    unity,
    /o\.radiance = col \* alpha;\s*o\.transmit = dstTransmit \* alpha \+ \(1\.0 - alpha\);/,
  );
  assert.doesNotMatch(unity, /Blend SrcAlpha OneMinusSrcAlpha/, 'no scalar straight-alpha blend');
  assert.doesNotMatch(unity, /\bsurfaceAlpha\b|\bcascadeSheetAlpha\b/);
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

// 8. Unity final composite (#499): kernel arithmetic through the shipped pass blend states.
{
  const optics = coreSource('waterOptics');
  const vec = (value: GlslValue): readonly number[] => value as readonly number[];
  const close = (actual: readonly number[], expected: readonly number[], label: string) =>
    actual.forEach((x, i) => assert.ok(Math.abs(x - expected[i]!) < 1e-9, `${label}: ${actual}`));
  const displacedBed = [0.8, 0.5, 0.2];
  const undisplacedBed = [0.1, 0.9, 0.6];
  // Nonzero optical depth (2 m) with chromatic extinction.
  const transmit = vec(evaluateKernel(optics, 'ashfoxBeerLambert', [[0.45, 0.09, 0.05], 2]));
  const inScatter = [0.02, 0.05, 0.06];
  const reflSky = [0.5, 0.6, 0.7];
  // Unity (#499): replay the shipped shader's own passes, in URP draw order (SRPDefaultUnlit then
  // UniversalForward) and in the fallback SubShader's source order, as `dst = src * S + dst * D`.
  // Without _CameraOpaqueTexture (_HasOpaqueTex = 0, its default) the undisplaced framebuffer gets
  // per-channel Beer-Lambert exactly once; with it the displaced bed is refracted into the body.
  const unityWater = readRepo('library/sdk/unity/v6/shaders/AshfoxWorldWater.shader');
  const layerOf = new Map(
    [
      ...unityWater.matchAll(
        /float4 (\w+)\(v2f i\) : SV_Target \{ return float4\(ashfoxWaterShade\(i\)\.(\w+), 1\.0\); \}/g,
      ),
    ].map((m) => [m[1]!, m[2]! as 'radiance' | 'transmit']),
  );
  assert.deepEqual([...layerOf.values()].sort(), ['radiance', 'transmit']);
  const subShaders = unityWater.split(/\n {4}SubShader\n/).slice(1);
  assert.equal(subShaders.length, 2, 'URP and fallback SubShaders');
  const lightModeOrder = ['SRPDefaultUnlit', 'UniversalForward'];
  const factor = (name: string, src: readonly number[]) =>
    ({ Zero: [0, 0, 0], One: [1, 1, 1], SrcColor: [...src] })[name]!;
  const pipelines = subShaders.map((sub) => {
    const urpTagged = /"RenderPipeline"="UniversalPipeline"/.test(sub);
    const passes = [...sub.matchAll(/\n {8}Pass\n[\s\S]*?ENDHLSL/g)].map((m) => {
      const blend = /Blend (\w+) (\w+), Zero One/.exec(m[0]);
      const frag = /#pragma fragment (\w+)/.exec(m[0]);
      const lightMode = /"LightMode"="(\w+)"/.exec(m[0])?.[1];
      assert.ok(blend && frag && layerOf.has(frag[1]!), 'pass blend state and fragment');
      assert.equal(lightMode !== undefined, urpTagged, 'only the URP SubShader tags LightMode');
      return { src: blend[1]!, dst: blend[2]!, layer: layerOf.get(frag[1]!)!, lightMode };
    });
    assert.equal(passes.length, 2);
    return urpTagged
      ? passes.sort(
          (a, b) => lightModeOrder.indexOf(a.lightMode!) - lightModeOrder.indexOf(b.lightMode!),
        )
      : passes;
  });
  const unityPixel = (
    pipeline: (typeof pipelines)[number],
    bed: number[],
    f: number,
    hasOpaqueTex: number,
    fb: readonly number[],
  ) => {
    const body = vec(
      evaluateKernel(optics, 'ashfoxBeerLambertBody', [
        hasOpaqueTex > 0.5 ? bed : [0, 0, 0],
        inScatter,
        [...transmit],
      ]),
    );
    const layers = {
      radiance: vec(
        evaluateKernel(optics, 'ashfoxWaterComposite', [
          [...body],
          reflSky,
          [...transmit],
          f,
          1,
          1,
        ]),
      ),
      transmit: vec(
        evaluateKernel(optics, 'ashfoxWaterFramebufferTransmit', [[...transmit], f, hasOpaqueTex]),
      ),
    };
    return pipeline.reduce((dst, pass) => {
      const s = layers[pass.layer];
      const sf = factor(pass.src, s);
      const df = factor(pass.dst, s);
      return dst.map((d, i) => s[i]! * sf[i]! + d * df[i]!);
    }, fb);
  };
  for (const pipeline of pipelines) {
    for (const f of [0, 0.02, 0.4, 0.96]) {
      const exact = (bed: readonly number[]) =>
        bed.map(
          (b, i) =>
            (b * transmit[i]! + inScatter[i]! * (1 - transmit[i]!)) * (1 - f) + reflSky[i]! * f,
        );
      close(
        unityPixel(pipeline, displacedBed, f, 0, undisplacedBed),
        exact(undisplacedBed),
        `Unity no opaque texture F=${f}: RGB Beer-Lambert once over the framebuffer`,
      );
      close(
        unityPixel(pipeline, displacedBed, f, 1, undisplacedBed),
        exact(displacedBed),
        `Unity opaque texture F=${f}: RGB Beer-Lambert once over the displaced bed`,
      );
    }
  }
  const noOpaque = unityPixel(pipelines[0]!, displacedBed, 0, 0, [1, 1, 1]);
  assert.ok(
    noOpaque[0]! < noOpaque[2]! - 0.1,
    `no-opaque framebuffer keeps chromatic extinction: ${noOpaque}`,
  );
}
