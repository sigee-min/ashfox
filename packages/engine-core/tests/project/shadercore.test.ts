import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  SHADER_CORE_MODULES,
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreDialect,
  type ShaderCoreModule,
} from "../../../../library/sdk/shader-core/emit";
import {
  SURFACE_CLASSES,
  SURFACE_TUNING,
} from "../../../../library/sdk/spec/surface";
import { testWorldWater } from "../support/look";
import { evaluateKernel, type GlslValue } from "../support/glslkernel";

const CORE_DIR = path.resolve(__dirname, "../../../../library/sdk/shader-core");
const source = (module: ShaderCoreModule): string =>
  fs.readFileSync(path.join(CORE_DIR, `${module}.core.glsl`), "utf8");
const vec = (value: GlslValue): readonly number[] => value as readonly number[];
const scalar = (value: GlslValue): number => value as number;
const DIALECTS: readonly ShaderCoreDialect[] = ["glsl", "gdshader", "hlsl"];

// 1. All kernels exist and emit deterministically in every dialect.
const EXPECTED_MODULES =
  "noise sky aerial waterOptics waterSurface waterCausticsV1 wetness surface terrainPom particles".split(
    " ",
  );
assert.deepEqual([...SHADER_CORE_MODULES], EXPECTED_MODULES);
const balanced = (text: string, open: string, close: string): boolean => {
  let depth = 0;
  for (const ch of text) {
    depth += ch === open ? 1 : ch === close ? -1 : 0;
    if (depth < 0) return false;
  }
  return depth === 0;
};
for (const module of SHADER_CORE_MODULES) {
  const kernel = source(module);
  assert.ok(
    /\bashfox\w+\s*\(/.test(kernel),
    `${module} declares ashfox kernels`,
  );
  for (const dialect of DIALECTS) {
    const first = emitShaderCore(module, kernel, dialect);
    assert.equal(
      emitShaderCore(module, kernel, dialect),
      first,
      `${module}/${dialect} deterministic`,
    );
    assert.equal(
      emitShaderCore(module, kernel.replace(/\n/g, "\r\n"), dialect),
      first,
      "EOL agnostic",
    );
    assert.ok(
      first.startsWith(
        `// Generated from library/sdk/shader-core/${module}.core.glsl (${dialect})`,
      ),
    );
    assert.ok(
      balanced(first, "(", ")") && balanced(first, "{", "}"),
      `${module}/${dialect} balanced`,
    );
    assert.ok(
      !/ashfoxVec3|[ \t]+$/m.test(first),
      `${module}/${dialect} fully lowered`,
    );
    if (dialect === "hlsl") {
      assert.ok(
        !/\b(vec[234]|ivec[234]|uvec[234]|mat[234]|mix|fract|mod)\b/.test(
          first,
        ),
        `${module} HLSL tokens`,
      );
    } else {
      assert.ok(
        !/\b(saturate|float[234]|uint[234]|lerp|frac)\b/.test(first),
        `${module}/${dialect} GLSL tokens`,
      );
    }
  }
  assert.equal(
    emitShaderCore(module, kernel, "glsl").split("\n").slice(1).join("\n"),
    emitShaderCore(module, kernel, "gdshader").split("\n").slice(1).join("\n"),
    "GLSL ES 300 and GDShader share one lowering",
  );
}

// 2. Mechanical translation rules.
const probe =
  "vec3 f(ivec2 c, mat3 m) { return mix(ashfoxVec3(saturate(fract(mod(1.0, 2.0)))), vec3(0.0), 0.5); }";
assert.equal(
  emitShaderCore("noise", probe, "hlsl").split("\n")[1],
  "float3 f(int2 c, float3x3 m) { return lerp(((float3)(saturate(frac(fmod(1.0, 2.0))))), float3(0.0), 0.5); }",
);
assert.equal(
  emitShaderCore("noise", probe, "glsl").split("\n")[1],
  "vec3 f(ivec2 c, mat3 m) { return mix(vec3(clamp(fract(mod(1.0, 2.0)), 0.0, 1.0)), vec3(0.0), 0.5); }",
);
assert.match(
  emitShaderCore(
    "noise",
    "float g(float x) { return saturate(saturate(x)); }",
    "gdshader",
  ),
  /clamp\(clamp\(x, 0\.0, 1\.0\), 0\.0, 1\.0\)/,
);
assert.throws(
  () => emitShaderCore("noise", "float x() { return 1.0; }", "wgsl"),
  /no registered translator/,
);
for (const impure of [
  "uniform float u;",
  "varying vec2 v;",
  "float s() { return texture(t, v).r; }",
  "#define X 1",
]) {
  assert.throws(() => emitShaderCore("noise", impure, "glsl"), /pure subset/);
}

{
  const optics = source("waterOptics");
  assert.doesNotMatch(
    optics,
    /normalize\(v \+ l\)/,
    "half vector is never normalized unguarded",
  );
  const ggx = (
    n: number[],
    v: number[],
    l: number[],
    rough = 0.08,
    dist = 30,
  ) =>
    evaluateKernel(optics, "ashfoxGgxToksvigSpec", [
      n,
      v,
      l,
      rough,
      dist,
      [60, 0.25],
    ]) as number;
  const up = [0, 1, 0];
  const norm = (v: number[]) => v.map((x) => x / Math.hypot(...v));
  const grazing = norm([1, 1e-7, 0]);
  const cases: readonly [string, number[], number[], number[], boolean][] = [
    [
      "opposing light at grazing view",
      up,
      grazing,
      grazing.map((x) => -x),
      false,
    ],
    ["exactly grazing view", up, [1, 0, 0], [-1, 0, 0], false],
    [
      "light below the surface",
      up,
      norm([0.3, 1, 0]),
      norm([0.2, -1, 0]),
      false,
    ],
    [
      "view below the surface",
      up,
      norm([0.3, -1, 0]),
      norm([0.2, 1, 0]),
      false,
    ],
    ["zero directions", up, [0, 0, 0], [0, 0, 0], false],
    ["grazing light, overhead view", up, up, norm([1, 1e-6, 0]), true],
    ["mirror reflection", up, norm([0.4, 1, 0]), norm([-0.4, 1, 0]), true],
  ];
  for (const [label, n, v, l, contributes] of cases) {
    const value = ggx(n, v, l);
    assert.ok(Number.isFinite(value) && value >= 0, `${label}: ${value}`);
    if (contributes) assert.ok(value > 0, `${label} contributes`);
    else assert.equal(value, 0, `${label} contributes nothing`);
  }
  for (let i = 0; i < 64; i += 1) {
    const dir = (k: number) =>
      norm([Math.sin(k * 1.7), Math.cos(k * 0.9), Math.sin(k * 2.3)]);
    const value = ggx(up, dir(i), dir(i + 31), (i % 8) / 8, i * 4);
    assert.ok(Number.isFinite(value) && value >= 0, `sweep ${i}: ${value}`);
  }
}

// Water optics (#361): Beer-Lambert, sun/sky irradiance, night zeroing, Fresnel and alpha floor.
{
  const optics = source("waterOptics");
  const waterLib = testWorldWater("shadercore.ashfox");
  for (const preset of Object.values(waterLib.presets)) {
    let previous = [1, 1, 1];
    for (let depth = 0; depth <= 24; depth += 0.5) {
      const transmit = vec(
        evaluateKernel(optics, "ashfoxBeerLambert", [
          [...preset.extinctionPerMeter],
          depth,
        ]),
      );
      transmit.forEach((t, i) => {
        assert.ok(
          t <= previous[i]! + 1e-12 && t > 0,
          `${preset.preset} transmit monotonic @${depth}m`,
        );
      });
      previous = [...transmit];
    }
    assert.ok(
      previous[0]! < previous[2]!,
      `${preset.preset} red extinguishes before blue`,
    );
  }
  const sunColor = [1, 0.96, 0.88];
  const sssView = [0, -0.6, 0.8];
  const sssLight = [0, 0.6, -0.8];
  const sss = (sun: readonly number[]) =>
    vec(
      evaluateKernel(optics, "ashfoxWaterSss", [
        sssView,
        sssLight,
        [...sun],
        [0.05, 0.085, 0.075],
        1.2,
      ]),
    );
  for (const sunHeight of [-1, -0.5, -0.2, -0.04]) {
    const sun = vec(
      evaluateKernel(optics, "ashfoxSunIrradiance", [sunColor, sunHeight]),
    );
    assert.deepEqual([...sun], [0, 0, 0], `night sun irradiance @${sunHeight}`);
    assert.deepEqual(
      sss(sun).map((x) => x + 0),
      [0, 0, 0],
      `night SSS is exactly zero @${sunHeight}`,
    );
  }
  const noon = vec(
    evaluateKernel(optics, "ashfoxSunIrradiance", [sunColor, 0.78]),
  );
  assert.deepEqual(
    [...noon],
    sunColor,
    "noon sun irradiance is the full sun colour",
  );
  assert.ok(
    sss(noon).every((x) => x > 0),
    "backlit crest scatters under daylight",
  );
  const golden = vec(
    evaluateKernel(optics, "ashfoxSunIrradiance", [sunColor, 0.08]),
  );
  assert.ok(golden[0]! > 0 && golden[0]! < 1, "golden hour irradiance ramps");
  const sky = [0.3, 0.42, 0.6];
  const overcast = vec(
    evaluateKernel(optics, "ashfoxWaterIrradiance", [sky, [0, 0, 0], 0.5]),
  );
  assert.deepEqual(
    [...overcast],
    sky,
    "sky ambient alone lights the body when the sun is gone",
  );
  const fresnel = (cos: number) =>
    scalar(evaluateKernel(optics, "ashfoxSchlickFresnel", [cos, 0.02, 0.96]));
  assert.ok(Math.abs(fresnel(1) - 0.02) < 1e-12, "normal incidence F0 = 0.02");
  assert.ok(
    fresnel(0) >= 0.94 && fresnel(0) <= 0.96,
    `grazing Fresnel ${fresnel(0)}`,
  );
  const alpha = (transmit: number[], reflectance: number) =>
    scalar(
      evaluateKernel(optics, "ashfoxWaterSurfaceAlpha", [
        transmit,
        reflectance,
        0.06,
      ]),
    );
  assert.equal(
    alpha([1, 1, 1], 0),
    0.06,
    "clear shallows sit on the 0.06 alpha floor",
  );
  assert.ok(alpha([0.01, 0.01, 0.01], 0) > 0.9, "deep water is near opaque");
  assert.ok(alpha([1, 1, 1], 0.96) > 0.9, "grazing reflection raises coverage");
  const body = vec(
    evaluateKernel(optics, "ashfoxBeerLambertBody", [
      [0.4, 0.3, 0.2],
      [0.1, 0.1, 0.1],
      [1, 1, 1],
    ]),
  );
  assert.deepEqual(
    [...body],
    [0.4, 0.3, 0.2],
    "zero-depth water shows the refracted bed untouched",
  );

  // Final composite (#499): straight-alpha blend `src * a + dst * (1 - a)` against the
  // undisplaced framebuffer must apply RGB Beer-Lambert exactly once and keep refraction.
  const close = (
    actual: readonly number[],
    expected: readonly number[],
    label: string,
  ) =>
    actual.forEach((x, i) =>
      assert.ok(Math.abs(x - expected[i]!) < 1e-9, `${label}: ${actual}`),
    );
  const blend = (
    body: number[],
    refl: number[],
    transmit: number[],
    f: number,
    scene: number,
  ) => {
    const surface = alpha(transmit, f);
    const src = vec(
      evaluateKernel(optics, "ashfoxWaterComposite", [
        body,
        refl,
        transmit,
        f,
        surface,
        scene,
      ]),
    );
    const a = scalar(
      evaluateKernel(optics, "ashfoxWaterCompositeAlpha", [surface, scene]),
    );
    return (dst: readonly number[]) =>
      src.map((s, i) => s * a + dst[i]! * (1 - a));
  };
  const displacedBed = [0.8, 0.5, 0.2];
  const undisplacedBed = [0.1, 0.9, 0.6];
  const transmit = vec(
    evaluateKernel(optics, "ashfoxBeerLambert", [[0.45, 0.09, 0.05], 2]),
  );
  const inScatter = [0.02, 0.05, 0.06];
  const refracted = [
    ...vec(
      evaluateKernel(optics, "ashfoxBeerLambertBody", [
        displacedBed,
        inScatter,
        [...transmit],
      ]),
    ),
  ];
  const reflSky = [0.5, 0.6, 0.7];
  for (const f of [0, 0.02, 0.4, 0.96]) {
    const lit = blend(refracted, reflSky, [...transmit], f, 1)(undisplacedBed);
    const once = displacedBed.map(
      (b, i) =>
        (b * transmit[i]! + inScatter[i]! * (1 - transmit[i]!)) * (1 - f) +
        reflSky[i]! * f,
    );
    close(
      lit,
      once,
      `scene colour F=${f}: RGB Beer-Lambert once over the displaced bed`,
    );
  }
  assert.ok(transmit[0]! < transmit[2]!, "probe transmit is chromatic");
  const lum = (v: readonly number[]) =>
    v[0]! * 0.2126 + v[1]! * 0.7152 + v[2]! * 0.0722;
  const clearScatter = [0.01, 0.02, 0.03];
  const clear = vec(
    evaluateKernel(optics, "ashfoxBeerLambert", [[0.4, 0.4, 0.4], 0.1]),
  );
  for (const f of [0.2, 0.96]) {
    const fb = blend(clearScatter, reflSky, [...clear], f, 0)(undisplacedBed);
    const expected = undisplacedBed.map(
      (d, i) =>
        reflSky[i]! * f +
        clearScatter[i]! * (1 - lum(clear)) * (1 - f) +
        d * lum(clear) * (1 - f),
    );
    close(
      fb,
      expected,
      `no scene colour F=${f}: reflection is not attenuated twice by coverage`,
    );
  }
}

// 3. Wetness gating: _SKY_EXPOSURE dry gate with early-out, never the cave-only _SKY_ACCESS.
const wetness = source("wetness");
assert.match(wetness, /ashfoxWetSkyMask\(float skyExposure,/);
assert.match(wetness, /skyExposure <= dryCutoff\) \{\n\s*return 0\.0;/);
assert.ok(
  !/skyAccess/i.test(wetness.replace(/^\/\/.*$/gm, "")),
  "wetness kernels never read _SKY_ACCESS",
);
assert.match(
  wetness,
  /void ashfoxApplyWetnessPbr\([^)]*\) \{\n\s*if \(wetMask <= 0\.0 && puddleMask <= 0\.0\) \{\n\s*return;/,
);

// 4. Marker splicing preserves outside bytes and indentation, and validates structure.
const emit = (module: ShaderCoreModule): string => `// ${module}\nbody();`;
const host =
  "pre\n  // @ashfox:generated-start noise\n  old\n  // @ashfox:generated-end noise\n\n// @ashfox:generated-start sky\n// @ashfox:generated-end sky\npost";
const spliced = spliceGeneratedBlocks(host, emit);
assert.equal(
  spliced,
  "pre\n  // @ashfox:generated-start noise\n  // noise\n  body();\n  // @ashfox:generated-end noise\n\n// @ashfox:generated-start sky\n// sky\nbody();\n// @ashfox:generated-end sky\npost",
);
assert.equal(
  spliceGeneratedBlocks(spliced, emit),
  spliced,
  "splicing is idempotent",
);
assert.equal(spliceGeneratedBlocks("no markers", emit), "no markers");
assert.throws(
  () => spliceGeneratedBlocks("// @ashfox:generated-end noise", emit),
  /stray end marker/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      "// @ashfox:generated-start wetness\n// @ashfox:generated-end wetness",
      emit,
    ),
  /requires an earlier 'noise'/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      "// @ashfox:generated-start noise\n// @ashfox:generated-start sky",
      emit,
    ),
  /nested block/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      "// @ashfox:generated-start noise\n// @ashfox:generated-end sky",
      emit,
    ),
  /closed by 'sky'/,
);
for (const nameless of [
  "// @ashfox:generated-start\nstale\n// @ashfox:generated-end",
  "  // @ashfox:generated-start  \nstale\n  // @ashfox:generated-end noise",
  "// @ashfox:generated-start noise\nstale\n// @ashfox:generated-end",
  "// @ashfox:generated-end",
  "// @ashfox:generated-startnoise\n// @ashfox:generated-endnoise",
]) {
  assert.throws(
    () => spliceGeneratedBlocks(nameless, emit),
    /missing its module name/,
    nameless,
  );
}

// 5. Ambient particles (#804): closed-form buoyancy/drag integration and size over life.
{
  const particles = source("particles");
  assert.throws(
    () =>
      spliceGeneratedBlocks(
        "// @ashfox:generated-start particles\n// @ashfox:generated-end particles",
        emit,
      ),
    /requires an earlier 'noise'/,
  );
  const atZero = vec(
    evaluateKernel(particles, "ashfoxParticleIntegrate", [
      [1, 2, 3],
      [2, 0, -1],
      1.5,
      0.5,
      0,
    ]),
  );
  assert.deepEqual([...atZero], [0, 0, 0], "zero age has zero displacement");
  const noDrag = vec(
    evaluateKernel(particles, "ashfoxParticleIntegrate", [
      [1, 0, 0],
      [4, 0, 0],
      -2,
      0,
      2,
    ]),
  );
  assert.ok(
    Math.abs(noDrag[0]! - 2) < 1e-6 && Math.abs(noDrag[1]! - -4) < 1e-6,
    "zero-drag ballistic",
  );
  const below = vec(
    evaluateKernel(particles, "ashfoxParticleIntegrate", [
      [0, 1, 0],
      [3, 0, 0],
      1,
      0.00099,
      1,
    ]),
  );
  const above = vec(
    evaluateKernel(particles, "ashfoxParticleIntegrate", [
      [0, 1, 0],
      [3, 0, 0],
      1,
      0.00101,
      1,
    ]),
  );
  for (let i = 0; i < 3; i += 1) {
    assert.ok(
      Math.abs(below[i]! - above[i]!) < 1e-4,
      `drag branch continuity axis ${i}`,
    );
  }
  const dragged = vec(
    evaluateKernel(particles, "ashfoxParticleIntegrate", [
      [0, 0, 0],
      [2, 0, 1],
      0.95,
      0.25,
      4,
    ]),
  );
  assert.ok(
    dragged[0]! > 0 && dragged[1]! > 0 && dragged[2]! > 0,
    "buoyancy rises and wind advects",
  );
  assert.equal(
    scalar(evaluateKernel(particles, "ashfoxParticleSize", [0.35, 1.45, 0])),
    0.35,
  );
  assert.equal(
    scalar(evaluateKernel(particles, "ashfoxParticleSize", [0.35, 1.45, 1])),
    1.45,
  );
  assert.equal(
    scalar(evaluateKernel(particles, "ashfoxParticleSize", [0.35, 1.45, -1])),
    0.35,
  );
}

const kernelBody = (kernel: string, name: string): string => {
  const head = new RegExp(`\\b\\w+\\s+${name}\\s*\\([^)]*\\)\\s*\\{`).exec(
    kernel,
  );
  assert.ok(head, name);
  const start = head.index + head[0].length;
  let depth = 1;
  let end = start;
  for (; depth > 0 && end < kernel.length; end += 1) {
    depth += kernel[end] === "{" ? 1 : kernel[end] === "}" ? -1 : 0;
  }
  assert.equal(depth, 0);
  return kernel.slice(start, end - 1);
};

// Execute the emitted hash, not a second set of hand-entered hash constants.
// The narrow lowering below models float32 arithmetic and wrapping unsigned products.
const compileBlockHash = () => {
  const noise = kernelBody(source("noise"), "ashfoxHash21")
    .replace(
      /vec3 p3 = fract\(p\.xyx \* ([\d.]+)\);/,
      "let a = fract(f(x * f($1))), b = fract(f(y * f($1))), c = a;",
    )
    .replace(
      /p3 \+= dot\(p3, p3\.yzx \+ ([\d.]+)\);/,
      "const d = f(f(f(a * f(b + f($1))) + f(b * f(c + f($1)))) + f(c * f(a + f($1)))); a = f(a + d); b = f(b + d); c = f(c + d);",
    )
    .replace(/fract\(\(p3\.x \+ p3\.y\) \* p3\.z\)/, "fract(f(f(a + b) * c))");
  const hash21 = new Function(
    "x",
    "y",
    `const f = Math.fround; const fract = v => f(v - Math.floor(v)); ${noise}`,
  ) as (x: number, y: number) => number;
  const surface = emitShaderCore("surface", source("surface"), "glsl");
  const body = kernelBody(surface, "ashfoxBlockHash")
    .replace(
      /uint\s+h\s*=\s*uint\(ashfoxHash21\(vec2\(float\(cell.x\), float\(cell.z\)\)\) \* ([\d.]+)\);/,
      "let h = (ashfoxHash21(cell.x, cell.z) * $1) >>> 0;",
    )
    .replace(/uint\(cell\.(\w)\) \* (\d+)u/g, "Math.imul(cell.$1, $2)")
    .replace(/\((h \^ \(h >> \d+u\))\) \* (\d+)u/g, "Math.imul($1, $2)")
    .replace(/\b(\d+)u\b/g, "$1")
    .replace(/h >> /g, "h >>> ")
    .replace(/return ([^;]+);/, "return ($1) >>> 0;");
  return new Function("ashfoxHash21", "cell", body).bind(
    null,
    hash21,
  ) as (cell: { x: number; y: number; z: number }) => number;
};

const adjacentCorrelation = (
  cells: Uint32Array,
  side: number,
  stride: number,
): number => {
  let [n, sx, sy, sxx, syy, sxy] = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < cells.length; i++) {
    if (Math.floor(i / stride) % side === side - 1) continue;
    const x = cells[i]! / 4294967296;
    const y = cells[i + stride]! / 4294967296;
    n++;
    sx += x;
    sy += y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
  }
  return (
    (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy))
  );
};

{
  const hash = compileBlockHash();
  const side = 100;
  const cells = new Uint32Array(side ** 3);
  const counts = [0, 0, 0, 0];
  for (let i = 0; i < cells.length; i++) {
    const cell = {
      x: (i % side) - 50,
      y: (Math.floor(i / side) % side) - 50,
      z: Math.floor(i / (side * side)) - 50,
    };
    const value = hash(cell);
    cells[i] = value;
    counts[value & 3]!++;
  }
  for (const count of counts)
    assert.ok(Math.abs(count / cells.length - 0.25) <= 0.01);
  const correlations = [1, side, side * side].map((stride) =>
    adjacentCorrelation(cells, side, stride),
  );
  assert.ok(
    correlations.every((value) => Math.abs(value) <= 0.02),
    String(correlations),
  );
  assert.equal(cells[0], hash({ x: -50, y: -50, z: -50 }));
  console.log(
    "surface hash rotation counts:",
    counts,
    "adjacent correlations:",
    correlations,
  );
}

{
  const surface = emitShaderCore("surface", source("surface"), "glsl");
  const width = SURFACE_TUNING.bevelWidthM;
  assert.equal(evaluateKernel(surface, "ashfoxEdgeBand", [0, width]), 1);
  assert.equal(evaluateKernel(surface, "ashfoxEdgeBand", [width, width]), 0);
  assert.equal(
    evaluateKernel(surface, "ashfoxEdgeBand", [width / 2, width]),
    0.5,
  );
  assert.equal(evaluateKernel(surface, "ashfoxEdgeBand", [-1, width]), 1);
  for (const [height, falloff] of [
    [SURFACE_TUNING.mossHeightM, SURFACE_TUNING.mossFalloff],
    [SURFACE_TUNING.grimeHeightM, SURFACE_TUNING.grimeFalloff],
    [SURFACE_TUNING.dampHeightM, SURFACE_TUNING.dampFalloff],
    [SURFACE_TUNING.dustHeightM, SURFACE_TUNING.dustFalloff],
  ]) {
    assert.equal(
      evaluateKernel(surface, "ashfoxWeatherGradient", [0, height, falloff]),
      1,
    );
    const atHeight = Number(
      evaluateKernel(surface, "ashfoxWeatherGradient", [
        height,
        height,
        falloff,
      ]),
    );
    assert.ok(Math.abs(atHeight - Math.exp(-falloff)) < 1e-12);
  }
  assert.ok(
    Object.isFrozen(SURFACE_CLASSES) && Object.isFrozen(SURFACE_TUNING),
  );
  for (const [name, spec] of Object.entries(SURFACE_CLASSES)) {
    assert.ok(Object.isFrozen(spec));
    assert.ok(
      name === "metal"
        ? spec.f0 === "albedo"
        : typeof spec.f0 === "number" && spec.f0 >= 0.02 && spec.f0 <= 0.08,
    );
    assert.ok(spec.microRoughnessAmp >= 0 && spec.microRoughnessAmp <= 0.12);
    assert.ok(
      spec.clearcoat >= 0 &&
        spec.clearcoat <= 1 &&
        spec.clearcoatRoughness >= 0 &&
        spec.clearcoatRoughness <= 1,
    );
  }
  assert.throws(
    () =>
      emitShaderCore(
        "surface",
        "float f() { return ashfoxSurfaceTuning(typo); }",
        "glsl",
      ),
    /unknown surface tuning key/,
  );
  assert.throws(
    () =>
      spliceGeneratedBlocks(
        "// @ashfox:generated-start surface\n// @ashfox:generated-end surface",
        (m) => emitShaderCore(m, source(m), "glsl"),
      ),
    /requires an earlier 'noise'/,
  );
}
