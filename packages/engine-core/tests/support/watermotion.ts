import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateKernel } from '../support/glslkernel';
import { evalWaterGerstner, type GlbWaterVertex } from '../support/winding';
import { emitShaderCore } from '../../../library/sdk/shader-core/emit';

const sdk = (file: string) =>
  fs.readFileSync(path.resolve(__dirname, '../../../library/sdk', file), 'utf8');
const vertex = sdk('three/adapters/v185/shaders/worldWater.vert.glsl');
assert.match(vertex, /disp = fade \* ashfoxWaterMotion/);
assert.match(vertex, /mix\(wn, ashfoxWaterNormal\(.*\), fade\)/);
let previous = 1;
for (let meters = 0; meters <= 128; meters += 0.25) {
  const fade = evaluateKernel(vertex, 'waveFade', [meters]) as number;
  if (meters <= 16) assert.equal(fade, 1);
  if (meters >= 56) assert.equal(fade, 0);
  assert.ok(fade <= previous && previous - fade < 0.01);
  previous = fade;
}
const core = sdk('shader-core/waterMotion.core.glsl');
const close = (a: readonly number[], b: readonly number[]) =>
  a.forEach((x, i) => assert.ok(Math.abs(x - b[i]!) < 1e-7, `${x} vs ${b[i]}`));
export const reference: GlbWaterVertex = {
  x: -17,
  y: 0.88,
  z: 35,
  depth: 0.5,
  marine: 0.42,
  fx: -0.28,
  fz: 0.6,
  cascX: 0.08,
  cascY: 0,
  motion: [1.4, 0.23, 0.86],
};
const wave = (v: GlbWaterVertex, t: number, projection = [1, 0, 0]) =>
  evaluateKernel(core, 'ashfoxWaterMotion', [
    [v.x, v.z],
    [v.fx, v.fz],
    v.depth * 64 + v.marine,
    [v.cascX, v.cascY],
    v.motion!,
    t,
    projection,
  ]) as readonly number[];
for (const [dialect, file, binding] of [
  [
    'glsl',
    'three/adapters/v185/shaders/worldWater.vert.glsl',
    'wp.xz, uv1, _water_depth, _water_cascade.xy, _water_motion, seconds',
  ],
  [
    'hlsl',
    'unity/adapters/v6/shaders/AshfoxWorldWater.shader',
    'p, v.wave.xy, v.wave.z, v.motion.zw, float3(v.motion.xy, v.wave.w), _AshfoxWaterTime',
  ],
  [
    'gdshader',
    'godot/adapters/v4/shaders/ashfox_world_water.gdshader',
    'wp.xz, CUSTOM1.xy, CUSTOM1.z, CUSTOM2.zw, vec3(CUSTOM2.xy, CUSTOM1.w), water_time',
  ],
] as const) {
  const src = sdk(file).replace(/^ +/gm, '');
  assert.ok(src.includes(emitShaderCore('waterMotion', core, dialect).replace(/^ +/gm, '')));
  assert.ok(src.includes('ashfoxWaterMotion(' + binding));
  if (dialect === 'gdshader') assert.ok(src.includes('inverse(MODEL_MATRIX) * vec4(disp, 0.0)'));
  if (dialect === 'hlsl') assert.ok(src.includes('worldPos += basis * disp'));
  for (const v of [
    reference,
    { ...reference, marine: 0 },
    { ...reference, marine: 0.999, depth: 12 },
    { ...reference, depth: 0 },
    { ...reference, cascY: 1 },
  ]) {
    for (const time of [0, 0.73, 31]) {
      const d = wave(v, time);
      const mirror = dialect === 'hlsl' ? -1 : 1;
      // Local (3,1,2), rotated 90 degrees around Y, scaled and translated.
      const local = [3 - d[2]! / 2, 1 + d[1]! / 3, 2 + (mirror * d[0]!) / 4];
      const world = [
        (mirror * v.x - 8 + 4 * local[2]!) * mirror,
        v.y - 3 + 3 * local[1]!,
        v.z + 6 - 2 * local[0]!,
      ];
      close(world, evalWaterGerstner(v, time));
      if (!v.depth || v.cascY) close(d, [0, 0, 0]);
      for (const axis of ['x', 'z'] as const) {
        const eps = 1e-5;
        const offset = (h: number) => wave({ ...v, [axis]: v[axis] + h }, time);
        const minus = offset(-eps);
        close(
          wave(v, time, axis === 'x' ? [0, 1, 0] : [0, 0, 1]),
          offset(eps).map((x, i) => (x - minus[i]!) / (2 * eps)),
        );
      }
    }
  }
}
assert.notDeepEqual(wave(reference, 0), wave(reference, 1));
assert.ok(Math.hypot(...wave({ ...reference, depth: 0.051 }, 1)) < 1e-5);
for (const file of ['unity/core/ManifestAndStream.cs', 'godot/core/world_batch.gd']) {
  for (const attr of ['_WATER_MOTION', '_WATER_DEPTH', '_WATER_CASCADE', 'TEXCOORD_1'])
    assert.ok(sdk(file).includes(attr));
}
