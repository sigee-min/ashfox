import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { emitShaderCore } from '../../../library/sdk/shader-core/emit';
import { VOLUME_NOISE_RANKS } from '../../../library/sdk/spec/ambient';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';

const sdk = (file: string) =>
  fs.readFileSync(path.resolve(__dirname, '../../../library/sdk', file), 'utf8');
const core = sdk('shader-core/volume.core.glsl');
const godot = sdk('godot/adapters/v4/shaders/volume.glsl');
const three = sdk('three/adapters/v185/shaders/worldVolume.glsl');
const unity = sdk('unity/adapters/v6/shaders/AshfoxVolume.shader');
for (const [shader, dialect] of [
  [godot, 'gdshader'],
  [three, 'glsl'],
  [unity, 'hlsl'],
] as const) {
  const block = shader
    .replace(/^ +/gm, '')
    .split('// @ashfox:generated-start volume\n')[1]
    ?.split('\n// @ashfox:generated-end volume')[0];
  assert.equal(block, emitShaderCore('volume', core, dialect).replace(/^ +/gm, ''));
}
assert.match(godot, /^const int ranks\[64\]/m);
assert.deepEqual(
  [...VOLUME_NOISE_RANKS].sort((a, b) => a - b),
  Array.from({ length: 64 }, (_, i) => i),
);
// Supply the tile lookup to the scalar interpreter, which has no array indexing.
const jitter = core.replace('ivec2 pixel', 'int rank').replace(/int rank = ranks\[.*?\];/, '');
for (const rank of VOLUME_NOISE_RANKS) {
  const noise = (rank * 4 + 2) / 255;
  for (const phase of [0.03125, 0.96875]) {
    assert.equal(
      evaluateKernel(jitter, 'ashfoxVolumeJitter', [rank, phase]),
      0.08 + 0.84 * noise + 0.12 * (((noise + phase) % 1) - 0.5),
    );
  }
}

const vec4 = (...values: GlslValue[]) => values.flat();
const height = [0, 1, 0, 0];
const clip = (y: number, slope: number, len: number) =>
  evaluateKernel(core, 'ashfoxVolumeClipFog', [[0, y, 0], [0, slope, 0], len, height, 1], { vec4 });
assert.equal(clip(0, 1, 0), 0);
assert.equal(clip(8, 0, 4), 0);
assert.equal(clip(0, 0, 4), 4);
assert.equal(clip(0, 1, 10), clip(10, -1, 10));
assert.match(
  godot,
  /ashfoxVolumeClipFog\([^;]+;\s*if \(len <= 0\.0\) return vec3\(0\);\s*float ds/,
);
assert.match(godot, /if \(clip\.w <= 0\.0\) break;\s*vec2 uv = clip\.xy \/ clip\.w/);
assert.match(godot, /if \(view_z\(uv,z\) >/);
assert.match(godot, /-view_z\(uv,texelFetch/);

// Bind the inverse matrix columns as vectors and compare the shader against full unprojection.
const viewZ = godot
  .replace('float view_z(', 'float view_z(vec4 m0,vec4 m1,vec4 m2,vec4 m3,')
  .replace(/inverse_projection\[(\d)\]/g, 'm$1');
const perspective = new THREE.PerspectiveCamera(58, 1.6, 0.1, 200).projectionMatrixInverse;
const ortho = new THREE.OrthographicCamera(-2, 3, 4, -1, 0.5, 80).projectionMatrixInverse;
const oblique = perspective.clone();
oblique.elements[2] = 0.05;
oblique.elements[7] = 0.1;
for (const matrix of [perspective, ortho, oblique]) {
  const columns = [0, 4, 8, 12].map((i) => matrix.elements.slice(i, i + 4));
  for (const depth of [0, 0.25, 1]) {
    const p = new THREE.Vector4(-0.5, 0.75, 1 - 2 * depth, 1).applyMatrix4(matrix);
    assert.equal(
      evaluateKernel(viewZ, 'view_z', [...columns, [0.25, 0.125], depth], { vec4 }),
      p.z / p.w,
    );
  }
}

const packer = sdk('godot/core/scattering.gd');
assert.match(
  packer,
  /maxf\(sphere\[1\] - data\[35\], 0\.0\)\s*sphere\[7\] = data\[44\] \* exp\(-height \* data\[45\]\)/,
);
assert.match(
  godot,
  /ashfoxVolumeHaloIntegral\([^;]+;\s*if \(integral <= 0\.0\) continue;\s*vec4 light = halos\[2\*i\+1\];\s*sum \+= light.rgb \* ashfoxVolumeHaloWeight\(integral, light.a, offset\)/,
);
const f = Math.fround;
const intrinsics = {
  atan: (x: GlslValue) => f(Math.atan(Number(x))),
  inversesqrt: (x: GlslValue) => f(1 / Math.sqrt(Number(x))),
  length: (v: GlslValue) => f(Math.hypot(...(v as readonly number[]))),
};
for (const y of [-1, 0, 1, 2, 3]) {
  const offset = [y, 0, 3] as const;
  const integral = Number(
    evaluateKernel(core, 'ashfoxVolumeHaloIntegral', [offset, [0, 0, 1], 6, 2], intrinsics, f),
  );
  // Camera rolled by 90 degrees, one metre above sea level. World up is view X.
  const seaLevel = 10;
  const cameraY = 11;
  const worldY = cameraY + y;
  const density = f(0.125 * Math.exp(-Math.max(worldY - seaLevel, 0) * 0.25));
  const weight = Number(
    evaluateKernel(core, 'ashfoxVolumeHaloWeight', [integral, density, offset], intrinsics, f),
  );
  const viewHeight = new THREE.Vector4(...offset, 1).dot(
    new THREE.Vector4(1, 0, 0, cameraY - seaLevel),
  );
  const oldDensity = f(0.125 * f(Math.exp(-Math.max(viewHeight, 0) * 0.25)));
  const previous = f(integral * oldDensity * Math.exp(-oldDensity * Math.hypot(...offset)));
  if (y >= 2) assert.equal(weight, 0);
  else {
    assert.ok(previous > 0);
    assert.ok(Math.abs(weight - previous) <= previous * 2 ** -22);
  }
}
