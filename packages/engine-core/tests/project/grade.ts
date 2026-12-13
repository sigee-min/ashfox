import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  WorldGradeLut,
  WORLD_GRADE_LUT_DEFINES as grid,
} from '../../../library/sdk/three/core/worldGradeLut';
import type { ResolvedLook } from '../../../library/sdk/spec/look';
import { WORLD_GRADE_FRAGMENT_GLSL } from '../../src/exports/worldSdk';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';

type Grade = ResolvedLook['grade'];
const luma = (c: number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
function tint(bytes: readonly number[]) {
  const c = bytes.map((v) => (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return c.map((v) => 0.65 + (0.35 * v) / Math.max(0.001, luma(c)));
}

function reference(rgb: number[], grade: Grade) {
  const x = Math.min(...rgb);
  let c = rgb.map((v) => v - (x >= 0.08 ? 0.04 : x * (1 - 6.25 * x)));
  const peak = Math.max(...c);
  if (peak === 0) return [0, 0, 0];
  if (peak >= 0.76) {
    const d = 1 - 0.76;
    const mapped = 1 - (d * d) / (peak + d - 0.76);
    const f = 1 - 1 / (1 + 0.15 * (peak - mapped));
    c = c.map((v) => ((1 - f) * v * mapped) / peak + f * mapped);
  }
  const k = luma(c),
    cool = tint(grade.coolRgb),
    warm = tint(grade.warmRgb);
  c = c.map((v, i) => v * ((1 - k) * cool[i]! + k * warm[i]!));
  const y = luma(c);
  const p = 0.18 * (y / 0.18) ** grade.contrast;
  const target = p > 0.9 && grade.contrast > 1 ? 1 - 0.01 / (p - 0.8) : Math.min(1, p);
  const offsets = c.map((v) => target * (v / y - 1) * grade.saturation);
  const factor = Math.min(
    1,
    ...offsets.map((v) => (v === 0 ? 1 : (0.99 * (v < 0 ? -target : 1 - target)) / v)),
  );
  return offsets.map((v) => target + v * factor);
}

function sample(texture: THREE.Data3DTexture, rgb: number[]) {
  const { data, width: n } = texture.image;
  assert.ok(data instanceof Uint16Array);
  const axis = rgb.map(
    (x) =>
      (Math.log2(x + grid.ASHFOX_GRADE_SHADOW_OFFSET) * grid.ASHFOX_GRADE_UV_SCALE +
        grid.ASHFOX_GRADE_UV_OFFSET) *
        n -
      0.5,
  );
  const out = [0, 0, 0];
  for (let corner = 0; corner < 8; corner++) {
    let i = 0,
      w = 1;
    axis.forEach((v, j) => {
      const hi = (corner >> j) & 1;
      i += Math.min(n - 1, Math.max(0, Math.floor(v) + hi)) * n ** j;
      w *= hi ? v - Math.floor(v) : 1 - (v - Math.floor(v));
    });
    for (let ch = 0; ch < 3; ch++)
      out[ch] = out[ch]! + w * THREE.DataUtils.fromHalfFloat(data[4 * i + ch]!);
  }
  return out;
}

// Execute only the scalar declarations in the emitted shader. This checks
// projection and arithmetic, not HLSL or Vulkan compilation or GPU precision.
function native(source: string) {
  const start = source.indexOf('float linearTint(');
  const end = source.indexOf(' displayLinear(', start);
  assert.ok(start >= 0 && end > start);
  const js = source
    .slice(start, source.lastIndexOf('}', end) + 1)
    .replace(
      /(?:float3|vec3|float) (\w+)\(([^)]*)\)/g,
      (_, name: string, args: string) =>
        'function ' + name + '(' + args.replace(/(?:float3|vec3|float) /g, '') + ')',
    )
    .replace(/(?:float3|vec3) result;/g, 'const result={};')
    .replace(/float /g, 'const ');
  const evaluate = new Function(
    'const {min,max,pow}=Math;' +
      js +
      ';return (rgb,c,w,s,k)=>neutralGrade(rgb,gradeTint(c),gradeTint(w),s,k)',
  )();
  const vector = ([r, g, b]: readonly number[]) => ({ r, g, b });
  return (rgb: number[], grade: Grade): number[] =>
    Object.values(
      evaluate(
        vector(rgb),
        vector(grade.coolRgb),
        vector(grade.warmRgb),
        grade.saturation,
        grade.contrast,
      ),
    );
}

// Run the emitted camera store and final exposure on a uniform, in-focus patch.
// One bloom level reproduces the same patch when upsampled.
function cameraPipeline(godot: string) {
  const camera: string = JSON.parse(godot.match(/^const CAMERA_COMPUTE := (.*)$/m)![1]!);
  assert.match(camera, /if \(c\.automatic == 0\.0\) ev = 0\.0;/);
  assert.match(godot, /as WorldGrade\)\.camera = _camera_effect/);
  assert.match(
    godot,
    /camera\.lens_history\(view\)[\s\S]*lens\.binding = 2\s+lens\.add_id\(history\)/,
  );
  assert.match(
    godot,
    /binding=2,std430\) readonly buffer Lens { float ev; float focus; float gain;/,
  );
  assert.match(camera, /buffer History { float ev; float focus; float gain;/);
  const store = camera.match(/imageStore\(scene, pixel, vec4\((.+), source\.a\)\)/)![1]!;
  const gain = camera.match(/gain = (.+);/)![1]!;
  const exposure = godot.match(/displayLinear\(hdr,.*params\.cool\.a,(.+)\);/)![1]!;
  const kernel = [
    'vec3 scenePatch(vec3 source, vec2 uv, float bias, float ev) { return ' + store + '; }',
    'float cameraGain(float bias, float ev) { return ' + gain + '; }',
    'float gradeEv(float fallback, float gain) { return ' + exposure + '; }',
  ]
    .join('\n')
    .replaceAll('c.bias', 'bias')
    .replace('params.post.x', 'fallback')
    .replace('lens.gain', 'gain');
  const ops = {
    resolve: (rgb: GlslValue) => rgb,
    exp2: (v: GlslValue) => 2 ** Number(v),
    log2: (v: GlslValue) => Math.log2(Number(v)),
  };
  return { kernel, ops };
}

function verifyCameraHighlights(godot: string) {
  const { kernel, ops } = cameraPipeline(godot);
  assert.match(godot, /imageStore\(frame,p,vec4\(c,src\.a\)\)/);
  const white = [255, 255, 255] as const;
  const grade = { coolRgb: white, warmRgb: white, saturation: 1, contrast: 1 };
  const neutral = native(godot);
  for (const stop of [-126, 0, 15, 16, 127]) {
    for (const [bias, adapted] of [
      [stop, 0],
      [0, stop],
    ] as const) {
      const rgb = [1, 4, 65504];
      const scene = evaluateKernel(
        kernel,
        'scenePatch',
        [rgb, [0.5, 0.5], bias, adapted],
        ops,
        Math.fround,
      );
      assert.deepEqual(scene, rgb);
      const gain = evaluateKernel(kernel, 'cameraGain', [bias, adapted], ops, Math.fround);
      const ev = evaluateKernel(kernel, 'gradeEv', [0, gain], ops, Math.fround);
      const exposed = evaluateKernel(
        godot,
        'displayLinear',
        [scene, white, white, 1, 1, ev],
        {
          ...ops,
          gradeTint: (v) => v,
          neutralGrade: (v) => v,
        },
        Math.fround,
      );
      assert.ok(Array.isArray(exposed));
      assert.deepEqual(
        exposed,
        rgb.map((channel) => Math.min(128, channel * 2 ** stop)),
      );
      const output = neutral(exposed, grade);
      assert.ok(
        output.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 1),
      );
    }
  }
}

function verifyCameraBloom(godot: string, threshold: number) {
  const { kernel, ops } = cameraPipeline(godot);
  const target = 1;
  function render(level: number, attached: boolean) {
    const rgb = [level, level, level];
    const scene = attached
      ? evaluateKernel(kernel, 'scenePatch', [rgb, [0.5, 0.5], target, 0], ops)
      : rgb;
    const scale = attached ? evaluateKernel(kernel, 'cameraGain', [target, 0], ops) : 1;
    const ev = evaluateKernel(kernel, 'gradeEv', [attached ? 0 : target, scale], ops);
    const bloom = evaluateKernel(godot, 'extractBloom', [scene, threshold]);
    assert.ok(Array.isArray(scene) && Array.isArray(bloom));
    const hdr = scene.map((v, i) => v + 0.25 * bloom[i]!);
    const exposed = evaluateKernel(godot, 'displayLinear', [hdr, rgb, rgb, 1, 1, ev], {
      ...ops,
      gradeTint: (v) => v,
      neutralGrade: (v) => v,
    });
    return { bloom, exposed };
  }
  for (const level of [1, 2]) {
    const before = render(level, false);
    const highlight = Math.max(0, level - threshold);
    assert.deepEqual(before.bloom, Array(3).fill(highlight));
    assert.deepEqual(before.exposed, Array(3).fill(2 * (level + 0.25 * highlight)));
    assert.deepEqual(render(level, true), before);
  }
}

function verifyBloom(unity: string, godot: string, runtime: string) {
  const threshold = Number(/BloomThreshold = ([\d.]+)f/.exec(runtime)?.[1]);
  assert.equal(threshold, 1.25);
  verifyCameraBloom(godot, threshold);
  verifyCameraHighlights(godot);
  assert.match(
    runtime,
    /"_AshfoxBloom", new Vector4\(AshfoxSdkTuning.BloomThreshold,\s+AshfoxSdkTuning.BloomStrength/,
  );
  assert.match(runtime, /Universal\.Bloom", c => SetParamValue\(c, "intensity", 0f\)/);
  const white = [255, 255, 255] as const;
  const grade = { coolRgb: white, warmRgb: white, saturation: 1, contrast: 1 };
  for (const source of [unity, godot]) {
    const emitter = [8, 8, 8];
    const extract = (rgb: number[]): GlslValue =>
      evaluateKernel(source.replaceAll('float3', 'vec3'), 'extractBloom', [rgb, threshold]);
    const compressed = native(source)(emitter, grade);
    assert.ok(compressed.every((value) => value > 0.99 && value < 1));
    assert.deepEqual(extract(compressed), [0, 0, 0]);
    assert.deepEqual(extract(emitter), [6.75, 6.75, 6.75]);
    assert.equal(source.match(/\bdisplayLinear\(/g)?.length, 2);
  }
  assert.match(
    unity,
    /hdr = SAMPLE_TEXTURE2D_X\([^;]+;\s+sum \+= weight \* extractBloom\(hdr, _AshfoxBloom\.x\)/,
  );
  assert.match(
    unity,
    /hdr = src\.rgb \+ bloomAt\(i\.texcoord\);\s+return float4\(displayLinear\(hdr,/,
  );
  assert.match(godot, /for step: int in maxi\(1, 2 \* levels\):\s+var down: bool = step < levels/);
  assert.match(godot, /var dst: int = step \+ 1 if down else 2 \* levels - step - 1/);
  assert.match(godot, /var src: int = dst - 1 if down else mini\(dst \+ 1, levels\)/);
  assert.match(
    godot,
    /values\[11\] = dst if down else -dst[\s\S]*?compute_list_add_barrier\(commands\)/,
  );
  assert.match(
    godot,
    /hdr = imageLoad\(source,[^;]+;\s+sum \+= params\.post\.w == 1\.0 \? extractBloom\(hdr, params\.post\.y\)/,
  );
  assert.match(godot, /imageStore\(frame,p,vec4\(downsample\(p\),0\.0\)\);\s+return;/);
  assert.match(
    godot,
    /hdr = src\.rgb;\s+if \(params\.post\.z > 0\.0\) hdr \+= params\.post\.z \* upsample\(p\);\s+vec3 c = displayLinear\(hdr,/,
  );
}

export function verifyGrade(unity: string, godot: string, runtime: string) {
  verifyBloom(unity, godot, runtime);
  const kernels = [native(unity), native(godot)];
  for (const source of [unity, godot]) {
    assert.match(source, /hdr \* exp2\(ev\)/);
    assert.doesNotMatch(source, /TONE_MAPPER_ACES|LinearToSRGB/);
  }
  const shader = WORLD_GRADE_FRAGMENT_GLSL;
  assert.match(shader, /min\(c \* exp2\(ev\), ASHFOX_GRADE_HDR_LIMIT\)/);
  assert.equal(shader.match(/ashfoxLinearToSrgb\(/g)?.length, 2);
  const neutral = [255, 255, 255] as const;
  const lut = new WorldGradeLut();
  for (const grade of [
    { contrast: 1, saturation: 1, coolRgb: neutral, warmRgb: neutral },
    { contrast: 1.1, saturation: 1.1, coolRgb: neutral, warmRgb: neutral },
    { contrast: 0.94, saturation: 1.08, coolRgb: [153, 201, 255], warmRgb: [255, 213, 157] },
  ] as const) {
    const texture = lut.resolve(grade);
    let last = -1;
    for (const value of [
      0, 0.005, 0.01, 0.03, 0.06, 0.09, 0.18, 0.22, 0.4, 0.8, 1, 2, 8, 32, 128,
    ]) {
      const rgb = [value, value, value];
      const actual = sample(texture, rgb);
      assert.ok(actual.every((v) => Number.isFinite(v) && v >= 0 && v <= 1));
      assert.ok(luma(actual) > last);
      last = luma(actual);
      if (grade.coolRgb === neutral) assert.ok(Math.max(...actual) - Math.min(...actual) < 0.001);
      check(rgb, grade, actual, kernels);
    }
    for (const rgb of [
      [0.8, 0.66, 0.45],
      [0.25, 0.39, 0.2],
      [0.006, 0.023, 0.16],
      [0.13, 0.009, 0.032],
      [9, 4, 1],
    ]) {
      const actual = sample(texture, rgb);
      assert.ok(actual.every((v) => v > 0 && v < 1));
      check(rgb, grade, actual, kernels);
    }
  }
  lut.dispose();
}
function check(
  rgb: number[],
  grade: Grade,
  actual: number[],
  kernels: ReturnType<typeof native>[],
) {
  const expected = reference(rgb, grade);
  for (const kernel of kernels)
    kernel(rgb, grade).forEach((v, i) => assert.ok(Math.abs(v - expected[i]!) < 1e-10));
  const display = evaluateKernel(WORLD_GRADE_FRAGMENT_GLSL, 'ashfoxLinearToSrgb', [actual]);
  assert.ok(Array.isArray(display));
  expected.forEach((v, i) => {
    // Half-float log-grid trilinear error is largest at the toe and shoulder.
    assert.ok(Math.abs(v - actual[i]!) < 0.006, JSON.stringify({ rgb, expected, actual }));
    const srgb = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
    assert.ok(
      Math.abs(srgb - display[i]!) < 0.025,
      JSON.stringify({ rgb, expected, actual, display }),
    );
  });
}
