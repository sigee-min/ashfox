import { waterDefines } from '../../src/sdk/shaderDefines';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generateRuntimeSdk } from '../../src';
import * as THREE from 'three';
import {
  WorldSsr,
  bindReceiverMask,
  setReceiverPass,
} from '../../../../packages/library/sdk/three/core/worldSsr';
import { THREE_V185_ADAPTER } from '../../../library/sdk/three/adapters/v185/adapter';
import { mockRenderer } from '../support/csmrenderer';
import path from 'node:path';
import { buildUnityRuntimeTuningBlock } from '../../src/sdk/unity/tuning';
import { buildGodotRuntimeTuningConsts } from '../../src/sdk/godot/tuning';
import { checkSsrPacking, checkSsrResources } from '../support/ssr';
import { evaluateKernel } from '../support/glslkernel';
import { emitShaderCore } from '../../../../packages/library/sdk/shader-core/emit';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';

const repo = path.resolve(__dirname, '../../../..');
const core = fs.readFileSync(
  path.join(repo, 'packages/library/sdk/shader-core/ssr.core.glsl'),
  'utf8',
);
const shaders = THREE_V185_ADAPTER.shaders;
const unity = generateRuntimeSdk('unity');
const unityShader = (name: string) => unity.find((file) => file.fileName === name)!.content;
const hlsl = unityShader('AshfoxSsr.shader');
assert.ok(hlsl.replace(/^        /gm, '').includes(emitShaderCore('ssr', core, 'hlsl')));
for (const name of ['TerrainArray', 'LeafBlock', 'Water', 'FoliageMask']) {
  const shader = unityShader('AshfoxWorld' + name + '.shader');
  assert.match(shader, /"LightMode"="DepthNormals"/);
  assert.equal(shader.match(/ashfoxSsrReceiverWeight\(/g)!.length >= 2, true);
}
const feature = unityShader('AshfoxVolumeFeature.cs');
assert.match(feature, /EnqueuePass\(_ssr\)[\s\S]*EnqueuePass\(_dof\)/);
for (const key of ['ssrScale', 'ssrHizLevels', 'ssrMaxIterations', 'ssrRefineSteps'])
  assert.ok(feature.includes('tier.' + key));
assert.match(hlsl, /Blend One One/);
assert.doesNotMatch(hlsl, /lessThan|greaterThan|@ashfox:hiz-fetch/);
const runtime = generateRuntimeSdk('godot')[0]!.content;
const emitted = (name: string): string =>
  JSON.parse(
    runtime
      .split('\n')
      .find((line) => line.startsWith('const ' + name + ' := '))!
      .split(' := ')
      .slice(1)
      .join(' := '),
  );
const compute = emitted('SSR_SHADER');
const tiers: typeof LOOK_QUALITY_TIERS = JSON.parse(
  runtime
    .split('\n')
    .find((line) => line.startsWith('const LOOK_QUALITY_TIERS := '))!
    .slice('const LOOK_QUALITY_TIERS := '.length),
);
assert.ok(compute.includes(emitShaderCore('ssr', core, 'gdshader')));
assert.deepEqual(runtime.match(/class \w+ extends CompositorEffect/g)?.sort(), [
  'class AmbientVolume extends CompositorEffect',
  'class WaterSsr extends CompositorEffect',
  'class WorldGrade extends CompositorEffect',
]);
const gradeRegistration = runtime
  .split('\n')
  .map((line) => line.trim())
  .filter(
    (line) => line.includes('WorldGrade.new(') || line.includes('effects.append(_grade_effect)'),
  );
assert.deepEqual(gradeRegistration, [
  '_grade_effect = WorldGrade.new(_grade_parameters())',
  'effects.append(_grade_effect)',
]);
for (const token of [
  '_bind_ssr(env)',
  'effects.push_front(_ssr)',
  'env.ssr_enabled = false',
  'needs_normal_roughness = true',
  'RenderingServer.frame_pre_draw.connect(_sync_water_receivers)',
  'RenderingServer.frame_pre_draw.disconnect(_sync_water_receivers)',
  'rd.free_rid(surfaces[entry])',
  'rd.free_rid(receiver)',
  'rd.free_rid(repeat_sampler)',
  'rd.free_rid(frame)',
  'EFFECT_CALLBACK_TYPE_POST_TRANSPARENT',
  '_tier.ssrScale <= 0',
  'plan.sizes.back() != size',
  'rd.compute_list_add_barrier(list)',
  'effects.erase(_ssr)',
  'rd.free_rid(hierarchy)',
  'rd.free_rid(reflection)',
  'rd.free_rid(shader)',
  'rd.free_rid(sampler)',
])
  assert.ok(runtime.includes(token), token);
for (const token of [
  'reduceDepth(pixel, params.stage)',
  'tracePixel(pixel)',
  'src.rgb += weight * upsample',
  'ashfoxSsrReceiverWeight(roughness, dot(normal, viewUp))',
  'decodeReceiver(textureLod(normalRoughness, uv, 0.0), params.viewUp.xyz)',
  'vec4 surface = receiver(uv)',
  'float weight = receiver(uv).w',
  'params.top, params.iterations, params.refine',
  'i < iterations && t < end',
  'i < refine',
])
  assert.ok(compute.includes(token), token);
// Replay the generated depth test, RGBA8 attachment write, and Forward+ decode.
const receiver = emitted('SSR_RECEIVER');
const water = emitted('WATER_SHADER');
for (const shader of [receiver, water]) assert.ok(shader.includes(waterDefines('godot')));
assert.ok(unityShader('AshfoxWorldWater.shader').includes(waterDefines('unity')));
assert.ok(water.includes('hint_depth_texture') && water.includes('depth_draw_always'));
assert.ok(!water.includes('depth_prepass_alpha'));
assert.ok(
  receiver.includes('imageStore(receivers, pixel, waterReceiver(normal, viewRay, ggx_roughness))'),
);
assert.ok(
  receiver.includes(
    'if (!visibleWater(z, texelFetch(depthBuffer, pixel, 0).r, fwidth(z))) discard',
  ),
);
const ssr = runtime.split('class WaterSsr extends CompositorEffect:')[1]!;
checkSsrResources(ssr);
assert.match(
  receiver,
  /vec3 viewRay = camera\.projection\[3\]\[3\] == 1\.0 \? vec3\(0\.0, 0\.0, -1\.0\) : eye;/,
);
assert.match(
  runtime,
  /_draw_water\(depth, normals,[^\n]+\n\s*var bindings: RID = _bindings\(shader, \[buffers.get_color_layer\(view\), depth, normals,/,
);
for (const tag of ['sky', 'displace', 'ripple', 'surface']) {
  const block = water
    .split('// @ashfox:' + tag + '-start')[1]!
    .split('// @ashfox:' + tag + '-end')[0]!;
  assert.ok(receiver.includes(block.trim()), tag);
}
checkSsrPacking(runtime, emitted);
assert.ok(water.includes('uHasRippleMap > 0.5'));
for (const key of ['ASHFOX_SUB_MAX_OPENINGS', 'ASHFOX_SUB_MAX_ZONES']) {
  for (const shader of [receiver, water, emitted('ASHFOX_TERRAIN_ARRAY_SHADER')]) {
    const header = '#define ' + key + ' ' + emitted(key);
    assert.ok(shader.includes(header) && shader.indexOf(header) < shader.indexOf('[' + key + ']'));
    assert.ok(shader.includes('< ' + key + ';'));
  }
  assert.ok(runtime.includes('.size() < ' + key + ' and'));
}

// Replay the shared fade and ripple normal at, inside and beyond the fade interval.
const fade = receiver.match(/float toksvig = [^;]+;\s+float distNormFade = [^;]+;/)![0];
const gain = receiver.match(/float gain = [^;]*distNormFade[^;]*;/)![0];
const probe = `float rippleGain(float toksvig_m, float dist, float waveAmp, float chopGain) {
  ${fade}
  ${gain}
  return gain;
}`;
const ripple = receiver.replace(
  'vec3 sampleRipple(',
  'vec3 sampleRipple(float uHasRippleMap, sampler2D ripple_map, ',
);
for (const distance of [-1, 0, 1]) {
  for (const dist of [0, 0.003, 1, 3, 5]) {
    const amplitude = evaluateKernel(probe, 'rippleGain', [distance, dist, 1, 1]);
    for (const hasMap of [0, 1]) {
      const normal = evaluateKernel(ripple, 'sampleRipple', [hasMap, 0, [0, 0], amplitude], {
        texture: () => [1, 0, 0, 1],
        ashfoxValueNoise: () => 0.5,
      });
      assert.ok(Array.isArray(normal) && normal.every(Number.isFinite));
    }
    if (dist === 0) assert.equal(amplitude, 1);
    if (dist === 1) assert.equal(amplitude, distance > 0 ? 1 : 0.36);
  }
}
for (const source of [compute, shaders.ssrTrace]) {
  const projection = source === compute ? 'params.projection' : 'uProjection';
  assert.ok(source.includes('vec3 v = ashfoxSsrViewRay(p, ' + projection + '[3][3])'));
  assert.ok(source.includes('reflect(v, n)') && source.includes('ashfoxSsrFresnel(dot(-v, n))'));
  for (const y of [-4, 4]) {
    const point = [0, y, -3];
    assert.deepEqual(evaluateKernel(source, 'ashfoxSsrViewRay', [point, 0]), [0, y / 5, -0.6]);
    const ray = evaluateKernel(source, 'ashfoxSsrViewRay', [point, 1]);
    assert.deepEqual(ray, [0, 0, -1]);
    for (const z of [0.6, -0.6]) {
      const encoded = evaluateKernel(receiver, 'waterReceiver', [[0, 0.8, z], ray, 0.06], {
        vec4: (...args) => args.flat(),
      });
      assert.ok(Array.isArray(encoded));
      assert.equal(encoded[3], (z > 0 ? 0.06 : 1) * (127 / 255));
    }
  }
  for (const name of ['traceRay', 'refineHit']) {
    assert.equal(source.split('vec4 ' + name + '(').length, 2);
  }
  assert.ok(source.includes('nextT = min(end, t + ashfoxSsrStep('));
  for (const depth of [0.999, 1, 1.001]) {
    let reconstructions = 0;
    const hit = evaluateKernel(
      source,
      'refineHit',
      [[0.5, 0.5, 0.99], [0, 0, 0.01], [0, 1], [0, 0, -1], 3],
      {
        vec4: (...args) => (args.length === 1 ? Array(4).fill(args[0]) : args.flat()),
        sceneDepth: () => depth,
        viewPoint: () => {
          reconstructions++;
          return [0, 0, -10];
        },
        viewNormal: () => [0, 0, 1],
        sceneColor: () => [1, 0, 0],
      },
    );
    assert.equal(reconstructions, depth >= 1 ? 0 : 2);
    assert.deepEqual(hit, depth >= 1 ? [0, 0, 0, 0] : [1, 0, 0, 1]);
  }
}
for (const source of [shaders.worldWaterFrag, shaders.aerial.fragPars]) {
  assert.match(source, /float ashfoxSsrReceiverWeight/);
  assert.doesNotMatch(source, /traceRay|refineHit/);
}
for (const source of [
  compute,
  shaders.ssrTrace,
  shaders.worldGradeFrag,
  shaders.worldWaterFrag,
  fs.readFileSync(
    path.join(repo, 'packages/library/sdk/godot/adapters/v4/shaders/water_fragment.glsl'),
    'utf8',
  ),
  water.slice(water.indexOf('void fragment()')),
]) {
  assert.doesNotMatch(source, /\binverse\s*\(/);
}
assert.match(ssr, /elif i == 5:\s*u.uniform_type = RenderingDevice.UNIFORM_TYPE_UNIFORM_BUFFER/);
assert.match(water, /sceneViewPosition\(SCREEN_UV, INV_PROJECTION_MATRIX\)/);
assert.match(compute, /binding = 5, std140\) uniform View \{\s*mat4 inverseProjection;\s*\} eye;/);
assert.match(
  compute,
  /mat4 projection;\s*vec4 viewUp;\s*int stage;\s*int top;\s*int iterations;\s*int refine;\s*\} params;/,
);
for (const token of [
  'var bytes := plan.inverse_projection(projection)',
  'rd.uniform_buffer_create(bytes.size(), bytes)',
  'rd.buffer_update(inverse_buffers[view], 0, bytes.size(), bytes)',
  'hierarchy, reflection, inverse_buffer]',
  'rd.free_rid(buffer)',
  'SsrPlan.set_stage(params, stage)',
])
  assert.ok(runtime.includes(token), token);

// Substitute only the matrix operation unsupported by the kernel interpreter.
const reconstruction = compute.replace('eye.inverseProjection * vec4(', 'unproject(');
for (const projection of [
  new THREE.Matrix4().makePerspective(
    -0.1,
    0.15,
    0.1,
    -0.1,
    0.1,
    200,
    THREE.WebGPUCoordinateSystem,
    true,
  ),
  new THREE.Matrix4().makeOrthographic(-4, 6, 5, -5, 0.1, 200, THREE.WebGPUCoordinateSystem, true),
]) {
  const bytes = Float32Array.from(projection.clone().invert().elements);
  assert.equal(bytes.byteLength, 64);
  const inverse = new THREE.Matrix4().fromArray(bytes);
  for (const point of [new THREE.Vector3(0, 0, -0.1), new THREE.Vector3(1, -2, -30)]) {
    const ndc = point.clone().applyMatrix4(projection);
    const result = evaluateKernel(
      reconstruction,
      'viewPoint',
      [[ndc.x * 0.5 + 0.5, ndc.y * 0.5 + 0.5, 1 - ndc.z]],
      {
        unproject: (...args) =>
          new THREE.Vector4().fromArray(args.flat()).applyMatrix4(inverse).toArray(),
      },
      Math.fround,
    );
    assert.ok(
      Array.isArray(result) && new THREE.Vector3().fromArray(result).distanceTo(point) < 1e-4,
    );
  }
}

const builtins = { vec4: (...args: (number | readonly number[])[]) => args.flat() };
const selectReceiver = (sceneZ: number, roughness: number, eye = [0, -1, -1]) => {
  // Upward bed, roughness 1, packed as in Forward+.
  let sample: readonly number[] = [0.5, 1, 0.5, 127 / 255];
  if (evaluateKernel(receiver, 'visibleWater', [0.6, sceneZ, 0])) {
    const encoded = evaluateKernel(
      receiver,
      'waterReceiver',
      [[0.6, 0.8, 0], eye, roughness],
      builtins,
    );
    assert.ok(Array.isArray(encoded));
    sample = encoded.map((channel: number) => Math.round(channel * 255) / 255);
  }
  const surface = evaluateKernel(compute, 'decodeReceiver', [sample, [0, 1, 0]], builtins);
  assert.ok(Array.isArray(surface));
  return surface;
};
const smooth = selectReceiver(0.6, 0.06);
// RGBA8 encodes the normal as (204, 230, 128), so decode before comparing.
const expectedNormal = new THREE.Vector3(153, 205, 1).normalize();
assert.ok(expectedNormal.distanceTo(new THREE.Vector3(smooth[0], smooth[1], smooth[2])) <= 1e-4);
assert.equal(smooth[3], 1);
for (const eye of [
  [0, 1, -1],
  [0, 0, -1],
]) {
  const underside = selectReceiver(0.6, 0.06, eye);
  assert.deepEqual(underside.slice(0, 3), smooth.slice(0, 3));
  assert.equal(underside[3], 0);
}
assert.equal(selectReceiver(0.7, 0.06)[3], 0);
assert.equal(selectReceiver(0.6, 0.5)[3], 0);
for (const [uv, dz, depth, facing, golden] of [
  [[0.5, 0.5], 0, 10, 1, 1],
  [[0.08, 0.5], 0.06, 10, 0.125, 0.125],
  [[0.1, 0], 0, 2, 1, 0],
  [[0.2, 0.3], -0.04, 1, 1, 0.5],
  [[0.5, 0.5], 0, 1, -1, 0],
] as const) {
  for (const source of [shaders.ssrTrace, compute, hlsl.replace(/\bfloat([234])\b/g, 'vec$1')]) {
    const actual =
      smooth[3] * Number(evaluateKernel(source, 'ashfoxSsrConfidence', [uv, dz, depth, facing]));
    assert.ok(Math.abs(actual - golden) <= 1e-4);
  }
}
assert.ok(shaders.ssrTrace.includes(emitShaderCore('ssr', core, 'glsl')));
for (const [tier, scale, iterations, refine, levels] of [
  ['ultra', 0.5, 48, 4, 5],
  ['high', 0.5, 28, 3, 5],
  ['balanced', 0.25, 12, 2, 3],
  ['mobile', 0, 0, 0, 0],
] as const) {
  const spec = tiers[tier];
  assert.deepEqual(spec, LOOK_QUALITY_TIERS[tier]);
  // Packed R32F Hi-Z and a single RGBA16F trace are reused by all views.
  for (const [width, height] of [
    [1920, 1080],
    [1919, 1079],
    [1, 1],
  ] as const) {
    let w: number = width,
      h: number = height,
      rows = 0,
      passes = 0;
    while (passes < spec.ssrHizLevels) {
      w = Math.ceil(w / 2);
      h = Math.ceil(h / 2);
      rows += h;
      passes++;
      if (w === 1 && h === 1) break;
    }
    const pixels =
      scale === 0
        ? 0
        : Math.max(1, Math.floor(width * spec.ssrScale)) *
          Math.max(1, Math.floor(height * spec.ssrScale));
    const bytes = 4 * Math.ceil(width / 2) * rows + 8 * pixels;
    assert.ok(bytes <= { ultra: 8200000, high: 8200000, balanced: 4700000, mobile: 0 }[tier]);
    assert.ok(
      pixels * spec.ssrMaxIterations <=
        { ultra: 24883200, high: 14515200, balanced: 1555200, mobile: 0 }[tier],
    );
    assert.ok(passes <= levels);
  }
  assert.deepEqual(
    [spec.ssrScale, spec.ssrMaxIterations, spec.ssrRefineSteps, spec.ssrHizLevels],
    [scale, iterations, refine, levels],
  );
}
for (const rough of [0.5, 0.9, 1])
  assert.equal(evaluateKernel(core, 'ashfoxSsrReceiverWeight', [rough, 1]), 0);
for (const rough of [0.08, 0.22, 0.35])
  assert.ok(Number(evaluateKernel(core, 'ashfoxSsrReceiverWeight', [rough, 1])) > 0);
assert.equal(evaluateKernel(core, 'ashfoxSsrReceiverWeight', [0.08, -1]), 0);
assert.equal(evaluateKernel(core, 'ashfoxSsrFresnel', [0]), 1);
assert.equal(evaluateKernel(core, 'ashfoxSsrFresnel', [1]), 0.04);

const confidence = (x: number, error = 0, facing = 1) =>
  Number(evaluateKernel(core, 'ashfoxSsrConfidence', [[x, 0.5], error, 10, facing]));
assert.equal(confidence(0), 0);
assert.equal(confidence(0.5), 1);
assert.equal(confidence(0.5, 1), 0);
assert.equal(confidence(0.5, 0, -1), 0);
for (const width of [1048, 1576]) {
  let previous = 0;
  for (let pixel = 0; pixel <= Math.ceil(width * 0.16); pixel++) {
    const next = confidence(pixel / width);
    assert.ok(next >= previous && next - previous <= 4 / 255);
    previous = next;
  }
}
const scene = new THREE.Scene();
const pass = new WorldSsr(LOOK_QUALITY_TIERS.high);
const source = new THREE.WebGLRenderTarget(64, 64);
pass.setSize(64, 64);
for (const camera of [new THREE.PerspectiveCamera(), new THREE.OrthographicCamera()]) {
  let traces = 0;
  pass.render(
    (material) => {
      if (material.name !== 'AshfoxSsr') return;
      traces++;
      assert.equal(material.uniforms.uInverse!.value, camera.projectionMatrixInverse);
      assert.match(material.fragmentShader, /vec4 h = uInverse \* vec4/);
    },
    scene,
    camera,
    source,
  );
  assert.equal(traces, 1);
}
source.dispose();
pass.dispose();
const { renderer } = mockRenderer(scene, 64, 64);
for (const transparent of [false, true]) {
  const mat = new THREE.MeshBasicMaterial({ transparent });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), mat);
  bindReceiverMask(mat);
  const draw = () =>
    mat.onBeforeRender(
      renderer,
      scene,
      new THREE.PerspectiveCamera(),
      mesh.geometry,
      mesh,
      new THREE.Group(),
    );
  setReceiverPass(scene, true);
  draw();
  assert.equal(mat.blendSrcAlpha, THREE.ZeroFactor);
  assert.equal(mat.blendDstAlpha, transparent ? THREE.OneMinusSrcAlphaFactor : THREE.ZeroFactor);
  setReceiverPass(scene, false);
  draw();
  assert.equal(mat.blending, THREE.NormalBlending);
  mesh.geometry.dispose();
  mat.dispose();
}
const retired =
  /\b(?:ASHFOX_REFL_DETAIL_LAYER|AshfoxReflectionTier|maxReflectionTier|reflectionTierIndex|reflectionTier|uAshfoxReflectionTier|puddle_env|worldWaterPlanar|reflRT|renderReflection|invalidateReflection|uPlanarReflMap|uHasPlanarRefl|planar[A-Z]\w*|reflMax\w*|reflMicroPropRadiusM)\b/;
for (const dir of [
  'packages/library/sdk/spec',
  'packages/library/sdk/three',
  'packages/library/sdk/godot',
  'packages/library/sdk/unity',
  'packages/engine-core/src/sdk/unity',
  'packages/engine-core/src/sdk/godot',
  'packages/render-core/src',
  'packages/engine-core/src/project/directory',
  'apps/cli/src/observe',
]) {
  for (const entry of fs.readdirSync(path.join(repo, dir), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (
      !entry.isFile() ||
      !/\.(ts|glsl|gd|gdshader|gdshaderinc|json|cs|shader|hlsl)$/.test(entry.name)
    )
      continue;
    const file = path.join(entry.parentPath, entry.name);
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, retired, file);
    if (/\/(godot|unity)$/.test(dir))
      assert.doesNotMatch(
        source,
        /planar|ReflDetailLayer|ReflMax|ReflMicro|_refl_|refl_max|reflection_tier|reflection_tex|waterCausticsV1/i,
        file,
      );
    if (['previewDecl.ts', 'contract.ts', 'weather.ts'].includes(entry.name))
      assert.doesNotMatch(source, /\breflections\b/, file);
  }
}
assert.equal(
  fs.existsSync(path.join(repo, 'packages/library/sdk/three/core/worldWaterPlanar.ts')),
  false,
);

const constants = (...parts: string[]) =>
  parts
    .join('\n')
    .split('\n')
    .filter((line) => /planar|refl/i.test(line));
assert.deepEqual(constants(waterDefines('unity'), buildUnityRuntimeTuningBlock('', '')), []);
assert.deepEqual(constants(waterDefines('godot'), buildGodotRuntimeTuningConsts()), []);
