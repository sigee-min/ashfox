import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ShaderCoreModule } from '../../../../packages/library/sdk/shader-core/emit';
import { testWorldWater } from '../support/look';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';

const CORE_DIR = path.resolve(__dirname, '../../../../packages/library/sdk/shader-core');
const source = (module: ShaderCoreModule): string =>
  fs.readFileSync(path.join(CORE_DIR, `${module}.core.glsl`), 'utf8');
const vec = (value: GlslValue): readonly number[] => value as readonly number[];
const scalar = (value: GlslValue): number => value as number;

{
  const optics = source('waterOptics');
  assert.doesNotMatch(optics, /normalize\(v \+ l\)/, 'half vector is never normalized unguarded');
  const ggx = (n: number[], v: number[], l: number[], rough = 0.08, dist = 30) =>
    evaluateKernel(optics, 'ashfoxGgxToksvigSpec', [n, v, l, rough, dist, [60, 0.25]]) as number;
  const up = [0, 1, 0];
  const norm = (v: number[]) => v.map((x) => x / Math.hypot(...v));
  const grazing = norm([1, 1e-7, 0]);
  const cases: readonly [string, number[], number[], number[], boolean][] = [
    ['opposing light at grazing view', up, grazing, grazing.map((x) => -x), false],
    ['exactly grazing view', up, [1, 0, 0], [-1, 0, 0], false],
    ['light below the surface', up, norm([0.3, 1, 0]), norm([0.2, -1, 0]), false],
    ['view below the surface', up, norm([0.3, -1, 0]), norm([0.2, 1, 0]), false],
    ['zero directions', up, [0, 0, 0], [0, 0, 0], false],
    ['grazing light, overhead view', up, up, norm([1, 1e-6, 0]), true],
    ['mirror reflection', up, norm([0.4, 1, 0]), norm([-0.4, 1, 0]), true],
  ];
  for (const [label, n, v, l, contributes] of cases) {
    const value = ggx(n, v, l);
    assert.ok(Number.isFinite(value) && value >= 0, `${label}: ${value}`);
    if (contributes) assert.ok(value > 0, `${label} contributes`);
    else assert.equal(value, 0, `${label} contributes nothing`);
  }
  for (let i = 0; i < 64; i += 1) {
    const dir = (k: number) => norm([Math.sin(k * 1.7), Math.cos(k * 0.9), Math.sin(k * 2.3)]);
    const value = ggx(up, dir(i), dir(i + 31), (i % 8) / 8, i * 4);
    assert.ok(Number.isFinite(value) && value >= 0, `sweep ${i}: ${value}`);
  }
}

// Water optics (#361): Beer-Lambert, sun/sky irradiance, night zeroing, Fresnel and alpha floor.
{
  const optics = source('waterOptics');
  const waterLib = testWorldWater('shadercore.ashfox');
  for (const preset of Object.values(waterLib.presets)) {
    let previous = [1, 1, 1];
    for (let depth = 0; depth <= 24; depth += 0.5) {
      const transmit = vec(
        evaluateKernel(optics, 'ashfoxBeerLambert', [[...preset.extinctionPerMeter], depth]),
      );
      transmit.forEach((t, i) => {
        assert.ok(
          t <= previous[i]! + 1e-12 && t > 0,
          `${preset.preset} transmit monotonic @${depth}m`,
        );
      });
      previous = [...transmit];
    }
    assert.ok(previous[0]! < previous[2]!, `${preset.preset} red extinguishes before blue`);
  }
  const sunColor = [1, 0.96, 0.88];
  const sssView = [0, -0.6, 0.8];
  const sssLight = [0, 0.6, -0.8];
  const sss = (sun: readonly number[]) =>
    vec(
      evaluateKernel(optics, 'ashfoxWaterSss', [
        sssView,
        sssLight,
        [...sun],
        [0.05, 0.085, 0.075],
        1.2,
      ]),
    );
  for (const sunHeight of [-1, -0.5, -0.2, -0.04]) {
    const sun = vec(evaluateKernel(optics, 'ashfoxSunIrradiance', [sunColor, sunHeight]));
    assert.deepEqual([...sun], [0, 0, 0], `night sun irradiance @${sunHeight}`);
    assert.deepEqual(
      sss(sun).map((x) => x + 0),
      [0, 0, 0],
      `night SSS is exactly zero @${sunHeight}`,
    );
  }
  const noon = vec(evaluateKernel(optics, 'ashfoxSunIrradiance', [sunColor, 0.78]));
  assert.deepEqual([...noon], sunColor, 'noon sun irradiance is the full sun colour');
  assert.ok(
    sss(noon).every((x) => x > 0),
    'backlit crest scatters under daylight',
  );
  const golden = vec(evaluateKernel(optics, 'ashfoxSunIrradiance', [sunColor, 0.08]));
  assert.ok(golden[0]! > 0 && golden[0]! < 1, 'golden hour irradiance ramps');
  const sky = [0.3, 0.42, 0.6];
  const overcast = vec(evaluateKernel(optics, 'ashfoxWaterIrradiance', [sky, [0, 0, 0], 0.5]));
  assert.deepEqual([...overcast], sky, 'sky ambient alone lights the body when the sun is gone');
  const fresnel = (cos: number) =>
    scalar(evaluateKernel(optics, 'ashfoxSchlickFresnel', [cos, 0.02, 0.96]));
  assert.ok(Math.abs(fresnel(1) - 0.02) < 1e-12, 'normal incidence F0 = 0.02');
  assert.ok(fresnel(0) >= 0.94 && fresnel(0) <= 0.96, `grazing Fresnel ${fresnel(0)}`);
  const alpha = (transmit: number[], reflectance: number) =>
    scalar(evaluateKernel(optics, 'ashfoxWaterSurfaceAlpha', [transmit, reflectance, 0.06]));
  assert.equal(alpha([1, 1, 1], 0), 0.06, 'clear shallows sit on the 0.06 alpha floor');
  assert.ok(alpha([0.01, 0.01, 0.01], 0) > 0.9, 'deep water is near opaque');
  assert.ok(alpha([1, 1, 1], 0.96) > 0.9, 'grazing reflection raises coverage');
  const body = vec(
    evaluateKernel(optics, 'ashfoxBeerLambertBody', [
      [0.4, 0.3, 0.2],
      [0.1, 0.1, 0.1],
      [1, 1, 1],
    ]),
  );
  assert.deepEqual(
    [...body],
    [0.4, 0.3, 0.2],
    'zero-depth water shows the refracted bed untouched',
  );

  // Final composite (#499): straight-alpha blend `src * a + dst * (1 - a)` against the
  // undisplaced framebuffer must apply RGB Beer-Lambert exactly once and keep refraction.
  const close = (actual: readonly number[], expected: readonly number[], label: string) =>
    actual.forEach((x, i) => assert.ok(Math.abs(x - expected[i]!) < 1e-9, `${label}: ${actual}`));
  const blend = (body: number[], refl: number[], transmit: number[], f: number, scene: number) => {
    const surface = alpha(transmit, f);
    const src = vec(
      evaluateKernel(optics, 'ashfoxWaterComposite', [body, refl, transmit, f, surface, scene]),
    );
    const a = scalar(evaluateKernel(optics, 'ashfoxWaterCompositeAlpha', [surface, scene]));
    return (dst: readonly number[]) => src.map((s, i) => s * a + dst[i]! * (1 - a));
  };
  const displacedBed = [0.8, 0.5, 0.2];
  const undisplacedBed = [0.1, 0.9, 0.6];
  const transmit = vec(evaluateKernel(optics, 'ashfoxBeerLambert', [[0.45, 0.09, 0.05], 2]));
  const inScatter = [0.02, 0.05, 0.06];
  const refracted = [
    ...vec(
      evaluateKernel(optics, 'ashfoxBeerLambertBody', [displacedBed, inScatter, [...transmit]]),
    ),
  ];
  const reflSky = [0.5, 0.6, 0.7];
  for (const f of [0, 0.02, 0.4, 0.96]) {
    const lit = blend(refracted, reflSky, [...transmit], f, 1)(undisplacedBed);
    const once = displacedBed.map(
      (b, i) => (b * transmit[i]! + inScatter[i]! * (1 - transmit[i]!)) * (1 - f) + reflSky[i]! * f,
    );
    close(lit, once, `scene colour F=${f}: RGB Beer-Lambert once over the displaced bed`);
  }
  assert.ok(transmit[0]! < transmit[2]!, 'probe transmit is chromatic');
  const lum = (v: readonly number[]) => v[0]! * 0.2126 + v[1]! * 0.7152 + v[2]! * 0.0722;
  const clearScatter = [0.01, 0.02, 0.03];
  const clear = vec(evaluateKernel(optics, 'ashfoxBeerLambert', [[0.4, 0.4, 0.4], 0.1]));
  for (const f of [0.2, 0.96]) {
    const fb = blend(clearScatter, reflSky, [...clear], f, 0)(undisplacedBed);
    const expected = undisplacedBed.map(
      (d, i) =>
        reflSky[i]! * f + clearScatter[i]! * (1 - lum(clear)) * (1 - f) + d * lum(clear) * (1 - f),
    );
    close(fb, expected, `no scene colour F=${f}: reflection is not attenuated twice by coverage`);
  }
}
