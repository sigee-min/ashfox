import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as THREE from "three";
import { generateAllRuntimeSdks } from "../../src";
import {
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreModule,
} from "../../../../library/sdk/shader-core/emit";
import {
  WATER_PRESET_IDS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
} from "../../../../library/sdk/spec";
import { testWorldWater } from "../support/look";
import { createAshfoxWaterMaterial } from "../../../../library/sdk/three/adapters/v185";
import { evaluateKernel, type GlslValue } from "../support/glslkernel";

// #361: write-once water optics adopted by Three.js, Godot 4 and Unity 6 water shaders.
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const readRepo = (rel: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const coreSource = (module: ShaderCoreModule): string =>
  readRepo(`library/sdk/shader-core/${module}.core.glsl`);

const WATER_SHADERS = [
  ["library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl", "glsl"],
  [
    "library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader",
    "gdshader",
  ],
  ["library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader", "hlsl"],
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
  "ashfoxSunIrradiance",
  "ashfoxWaterSss",
  "ashfoxSchlickFresnel",
  "ashfoxWaterComposite",
  "ashfoxGgxToksvigSpec",
  "ashfoxValueNoise",
];
// Three.js is hard-cut to water optics v2; Godot/Unity receive the blocks with bindings staged (#1177, #1178).
const THREE_V2_CALLS = [
  "ashfoxWaterSunCaustics",
  "ashfoxWaterTransmittance",
  "ashfoxWaterSingleScatter",
  "ashfoxWaterRefractOffset",
  "ashfoxWaterFoam",
  "ashfoxWaterSurfaceAlpha",
  "ashfoxWaterCompositeAlpha",
];
const STAGED_LEGACY_CALLS = [
  "ashfoxWaterCaustics",
  "ashfoxWaterIrradiance",
  "ashfoxWaterExtinction",
  "ashfoxBeerLambert",
  "ashfoxWaterInScatter",
];
const ENGINE_KERNEL_CALLS: Record<
  (typeof WATER_SHADERS)[number][1],
  readonly string[]
> = {
  glsl: THREE_V2_CALLS,
  gdshader: [
    ...STAGED_LEGACY_CALLS,
    "ashfoxWaterSurfaceAlpha",
    "ashfoxWaterCompositeAlpha",
  ],
  hlsl: [...STAGED_LEGACY_CALLS, "ashfoxWaterSceneComposite"],
};

// 1. Byte-for-byte generated noise + waterOptics + waterSurface blocks and kernel consumption in all three engines.
for (const [rel, dialect] of WATER_SHADERS) {
  const src = readRepo(rel);
  const modules: ShaderCoreModule[] = ["noise", "waterOptics", "waterSurface"];
  if (dialect !== "glsl") modules.push("waterCausticsV1");
  for (const module of modules) {
    assert.match(
      src,
      new RegExp(`// @ashfox:generated-start ${module}\\n`),
      `${rel} ${module}`,
    );
    assert.ok(
      src.includes(
        emitShaderCore(module, coreSource(module), dialect).split("\n")[0]!,
      ),
      `${rel} ${module} is emitted in ${dialect}`,
    );
  }
  assert.equal(
    spliceGeneratedBlocks(src, (module) =>
      emitShaderCore(module, coreSource(module), dialect),
    ),
    src,
    `${rel} generated blocks are byte-identical to shader-core`,
  );
  const authored = src.replace(
    /\/\/ @ashfox:generated-start (\w+)[\s\S]*?\/\/ @ashfox:generated-end \1/g,
    "",
  );
  for (const call of [...KERNEL_CALLS, ...ENGINE_KERNEL_CALLS[dialect]]) {
    assert.match(
      authored,
      new RegExp(`\\b${call}\\(`),
      `${rel} consumes ${call}`,
    );
  }
  if (dialect !== "glsl") {
    assert.doesNotMatch(authored, /\bashfoxWaterSunCaustics(?:Octaves)?\(/);
  }
  for (const literal of LEGACY_CYAN_LITERALS) {
    assert.doesNotMatch(
      src,
      literal,
      `${rel} keeps no legacy cyan literal ${literal.source}`,
    );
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
  const frag = readRepo(
    "library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl",
  );
  assert.doesNotMatch(frag, /0\.38, 0\.97/);
  assert.doesNotMatch(frag, /fresnel \* 0\.72/);
  assert.doesNotMatch(frag, /0\.02, 0\.94\)/);
  assert.doesNotMatch(frag, /, 0\.05\);\s*\n\s*float caustics/);
  assert.doesNotMatch(frag, /glossBroad|specSparkle|pow\(max\(dot\(N, H\)/);
  assert.match(
    frag,
    /ashfoxWaterSurfaceAlpha\(transmit, reflWeight, ASHFOX_WATER_MIN_ALPHA\)/,
  );
  assert.match(
    frag,
    /ashfoxSchlickFresnel\(dot\(N, V\), ASHFOX_FRESNEL_F0, ASHFOX_FRESNEL_MAX\)/,
  );
  assert.match(
    frag,
    /body \+= waterBedCausticLight\(rawCaustics, sunIrrad, extinction, viewPathM\)/,
  );
  assert.match(frag, /ashfoxWaterSss\(V, L, sunIrrad, uWaterSssTint,/);
  assert.match(
    frag,
    /vec3 sunIrrad = ashfoxSunIrradiance\(uSunColor, L\.y\) \* skyAccess;/,
  );
}

// 3. Std water presets SSOT: presets, Fresnel/alpha bounds, tuning parity, restrained grade.
{
  const waterLib = testWorldWater("sdkwateroptics.ashfox");
  assert.deepEqual(
    Object.keys(waterLib.presets).sort(),
    [...WATER_PRESET_IDS].sort(),
  );
  for (const id of [
    "alpine_stream",
    "coastal_shallow",
    "deep_ocean",
    "temperate_river",
  ] as const) {
    const preset = waterLib.presets[id];
    assert.equal(preset.fresnelMax, WORLD_WATER_TUNING.fresnelMax);
    assert.equal(preset.minSurfaceAlpha, WORLD_WATER_TUNING.minSurfaceAlpha);
    assert.equal(
      preset.toksvigDistMeters,
      WORLD_WATER_TUNING.toksvigDistMeters,
    );
    assert.equal(
      preset.toksvigRoughnessGain,
      WORLD_WATER_TUNING.toksvigRoughnessGain,
    );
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
  assert.equal(WORLD_ATMO_TUNING.gradeVibrance, 0.08);
}

// 4. Three.js optical override uniforms default to the tuning and accept ResolvedWater overrides.
{
  const waterLib = testWorldWater("sdkwateroptics.ashfox");
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshStandardMaterial(),
  );
  const defaults = createAshfoxWaterMaterial(new Set([mesh]));
  const rgb = (name: string, mat = defaults) =>
    (mat.uniforms[name]!.value as THREE.Vector3).toArray();
  assert.deepEqual(rgb("uWaterShallowCol"), [
    ...WORLD_WATER_TUNING.shallowScatter,
  ]);
  assert.deepEqual(rgb("uWaterDeepCol"), [...WORLD_WATER_TUNING.deepScatter]);
  assert.deepEqual(rgb("uWaterAbsorbCoeff"), [
    ...WORLD_WATER_TUNING.extinctionPerMeter,
  ]);
  assert.deepEqual(rgb("uWaterSssTint"), [...WORLD_WATER_TUNING.sssTint]);
  assert.match(
    defaults.fragmentShader,
    /#define ASHFOX_WATER_MIN_ALPHA 0\.06\n/,
  );
  assert.match(defaults.fragmentShader, /#define ASHFOX_FRESNEL_MAX 0\.96\n/);
  const alpine = {
    id: "river_0",
    kind: "stream" as const,
    ...waterLib.presets.alpine_stream,
    godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
    underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
  };
  const overridden = createAshfoxWaterMaterial(new Set([mesh]), undefined, {
    resolved: alpine,
  });
  assert.deepEqual(rgb("uWaterAbsorbCoeff", overridden), [
    ...alpine.extinctionPerMeter,
  ]);
  assert.deepEqual(rgb("uWaterShallowCol", overridden), [
    ...alpine.scatterAlbedo,
  ]);
  assert.deepEqual(rgb("uWaterDeepCol", overridden), [
    ...WORLD_WATER_TUNING.deepScatter,
  ]);
}

// 5. Generated Godot/Unity water shaders carry the spec optical defines.
{
  const sdks = generateAllRuntimeSdks(["world.demo"]);
  const gd = sdks.godot.find(
    (f) => f.fileName === "ashfox_world_water.gdshader",
  )!.content;
  const cs = sdks.unity.find(
    (f) => f.fileName === "AshfoxWorldWater.shader",
  )!.content;
  const triple = (rgb: readonly number[]) =>
    rgb.map((v) => String(v).replace(/\./g, "\\.")).join(", ");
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
  assert.match(
    cs,
    /_ShallowColor \("Shallow Scatter Tint", Color\) = \(1, 1, 1, 1\)/,
  );
}

// 6. Final composite call sites (#499): every engine composites through the shared kernel, so the
// refracted body's RGB Beer-Lambert is written opaque once instead of being re-blended over the
// undisplaced framebuffer, and Godot/Unity feed raw N.V to the shared Schlick (no grazing floor).
{
  const authoredOf = (rel: string) =>
    readRepo(rel).replace(
      /\/\/ @ashfox:generated-start (\w+)[\s\S]*?\/\/ @ashfox:generated-end \1/g,
      "",
    );
  const three = authoredOf(
    "library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl",
  );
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

  const gd = authoredOf(
    "library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader",
  );
  assert.match(gd, /const float ASHFOX_WATER_HAS_SCENE_COLOR = 1\.0;/);
  assert.match(
    gd,
    /vec3 scene_bg = texture\(screen_texture, safe_refr_uv\)\.rgb;/,
  );
  assert.match(
    gd,
    /vec3 body = ashfoxBeerLambertBody\(scene_bg, in_scatter, transmit\);/,
  );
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

  const unity = authoredOf(
    "library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader",
  );
  assert.match(unity, /_HasOpaqueTex \("Use Camera Opaque Color", Float\) = 0/);
  assert.match(unity, /safeRefrUv = validRefr \? refrUv : screenUv;/);
  assert.match(
    unity,
    /float3 sceneBed = hasSceneColor > 0\.5 \? ashfoxWaterSceneSample\(safeRefrUv, sceneSource\) : shallowScatter \* waterIrrad;\s*float3 sceneBehind = hasSceneColor > 0\.5 \? ashfoxWaterSceneSample\(screenUv, sceneSource\) : sceneBed;\s*float3 body = ashfoxBeerLambertBody\(sceneBed, inScatter, transmit\);/,
  );
  assert.match(
    unity,
    /float3 col = ashfoxWaterComposite\(body, reflCol, transmit, reflWeight, 1\.0, 1\.0\);/,
  );
  assert.match(
    unity,
    /return ashfoxWaterSceneComposite\(col, sceneBehind, alpha\);/,
  );
  // Hard cut: no framebuffer multiply/add passes, destination weight or scalar straight alpha.
  assert.doesNotMatch(
    unity,
    /dstTransmit|FramebufferTransmit|SRPDefaultUnlit|ZWrite Off|Cull Back/,
  );
  assert.doesNotMatch(
    unity,
    /^\s*Blend (?!Off\b)/m,
    "water blending is disabled",
  );
  assert.doesNotMatch(unity, /\bsurfaceAlpha\b|\bcascadeSheetAlpha\b/);
  assert.match(
    unity,
    /float effNdotV = lerp\(dot\(N, V\), max\(dot\(N, V\), 0\.42\), isVert\);/,
  );

  for (const src of [gd, unity]) {
    assert.doesNotMatch(
      src,
      /, 0\.02\)/,
      "no grazing cosine floor before Schlick",
    );
    assert.doesNotMatch(
      src,
      /body_?[aA]lpha/,
      "no hand-rolled body coverage composite",
    );
  }
}

// 7. Unity binds live stage sun and sky to water materials, including ones already bound.
{
  const cs = [
    readRepo("library/sdk/unity/core/ManifestAndStream.cs"),
    readRepo("library/sdk/unity/core/WaterAndAtmoMath.cs"),
    readRepo("library/sdk/unity/adapters/v6/AdapterV6.cs"),
  ].join("\n");
  const method = (name: string): string => {
    const head = new RegExp(
      `\\b(?:public|private)[^\\n(]*\\b${name}\\([^)]*\\)\\s*\\{`,
    ).exec(cs);
    assert.ok(head, `${name} declared`);
    let depth = 1;
    let end = head.index + head[0].length;
    for (; depth > 0; end += 1)
      depth += cs[end] === "{" ? 1 : cs[end] === "}" ? -1 : 0;
    return cs.slice(head.index, end);
  };
  const stage = method("ApplyAtmosphereStage");
  assert.match(
    stage,
    /_waterSunDir = sunDir; _waterSunColor = sunCol \* \(0\.2f \+ 0\.8f \* daylight\); _waterSkyColor = zenith; _waterHorizonColor = horizon;\s*PushWaterAtmosphere\(\);/,
    "stage changes push sun/sky to water",
  );
  const push = method("PushWaterAtmosphere");
  assert.match(push, /ApplyWaterAtmosphere\(_waterMaterial\);/);
  assert.match(
    push,
    /for \(int i = _waterMaterials\.Count - 1;[\s\S]*ApplyWaterAtmosphere\(m\);/,
  );
  const apply = method("ApplyWaterAtmosphere");
  for (const [prop, field, setter] of [
    ["_SunDir", "_waterSunDir", "SetVector"],
    ["_SunColor", "_waterSunColor", "SetColor"],
    ["_SkyColor", "_waterSkyColor", "SetColor"],
    ["_HorizonColor", "_waterHorizonColor", "SetColor"],
  ] as const) {
    assert.match(
      apply,
      new RegExp(`m\\.${setter}\\("${prop}", ${field}\\)`),
      `${prop} bound`,
    );
  }
  assert.match(
    apply,
    /m\.SetFloat\("_HasOpaqueTex", WaterSceneColorFlag\(\)\)/,
  );
  assert.match(
    apply,
    /m\.SetFloat\("_HasDepthTex", RenderPipelineFlag\("supportsCameraDepthTexture"\)\)/,
  );
  assert.match(
    method("ApplyWaterMaterialCached"),
    /_waterMaterials\.Add\(mat\);\s*ApplyWaterAtmosphere\(mat\);/,
    "late-bound water material receives the current stage",
  );
  assert.match(
    cs,
    /_waterMatSet\.Add\(r\.sharedMaterial\)\) \{ _waterMaterials\.Add\(r\.sharedMaterial\); ApplyWaterAtmosphere\(r\.sharedMaterial\); \}/,
    "scene-discovered water materials receive the current stage",
  );
  const shader = readRepo(
    "library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader",
  );
  for (const prop of ["_SunDir", "_SunColor", "_SkyColor", "_HorizonColor"]) {
    assert.match(
      shader,
      new RegExp(`float4 ${prop};`),
      `${prop} is a per-material property`,
    );
  }
}

// 8. Unity final composite (#499): one opaque forward pass after opaques over the captured scene.
{
  const unityWater = readRepo(
    "library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader",
  );
  const subShaders = unityWater.split(/\n {4}SubShader\n/).slice(1);
  assert.equal(subShaders.length, 2, "URP and Built-in SubShaders");
  const states = subShaders.map((sub) => {
    assert.match(sub, /"Queue"="Transparent"/, "drawn after opaques");
    const passes = [...sub.matchAll(/\n {8}Pass\n[\s\S]*?ENDHLSL/g)].map(
      (m) => m[0],
    );
    assert.equal(passes.length, 1, "one forward pass");
    const pass = passes[0]!;
    for (const state of ["Blend Off", "ZWrite On", "Cull Off"])
      assert.match(pass, new RegExp(state));
    assert.doesNotMatch(
      pass,
      /Cull (Back|Front)/,
      "underwater camera sees the upward water quad",
    );
    return {
      urp: /"RenderPipeline"="UniversalPipeline"/.test(sub),
      lightMode: /"LightMode"="(\w+)"/.exec(pass)?.[1],
      frag: /#pragma fragment (\w+)/.exec(pass)?.[1],
      grab: /GrabPass \{ "(\w+)" \}\s*Pass/.exec(sub)?.[1],
      blendOff: /Blend Off/.test(pass),
      zWrite: /ZWrite On/.test(pass),
    };
  });
  assert.deepEqual(
    states.map(({ urp, lightMode, frag, grab }) => ({
      urp,
      lightMode,
      frag,
      grab,
    })),
    [
      {
        urp: true,
        lightMode: "UniversalForward",
        frag: "fragUrp",
        grab: undefined,
      },
      {
        urp: false,
        lightMode: undefined,
        frag: "fragBuiltin",
        grab: "_AshfoxWaterGrab",
      },
    ],
  );
  const sourceOf = new Map(
    [
      ...unityWater.matchAll(
        /float4 (\w+)\(v2f i\) : SV_Target \{ return float4\(ashfoxWaterShade\(i, ([^;]+)\), 1\.0\); \}/g,
      ),
    ].map((m) => [m[1]!, m[2]!]),
  );
  assert.equal(
    sourceOf.get("fragUrp"),
    "step(0.5, _HasOpaqueTex)",
    "URP samples the opaque texture",
  );
  assert.equal(
    sourceOf.get("fragBuiltin"),
    "2.0",
    "Built-in samples the named GrabPass",
  );
  assert.match(
    unityWater,
    /if \(sceneSource > 1\.5\) \{[\s\S]*?tex2Dlod\(_AshfoxWaterGrab, [\s\S]*?\}\s*return tex2Dlod\(_CameraOpaqueTexture, /,
  );

  // Kernel arithmetic of the shipped composite at 2 m chromatic optical depth.
  const optics = coreSource("waterOptics");
  const vec = (value: GlslValue): readonly number[] =>
    value as readonly number[];
  const close = (
    actual: readonly number[],
    expected: readonly number[],
    label: string,
  ) =>
    actual.forEach((x, i) =>
      assert.ok(Math.abs(x - expected[i]!) < 1e-9, `${label}: ${actual}`),
    );
  const transmit = vec(
    evaluateKernel(optics, "ashfoxBeerLambert", [[0.45, 0.09, 0.05], 2]),
  );
  const inScatter = [0.02, 0.05, 0.06];
  const reflSky = [0.5, 0.6, 0.7];
  const shade = (
    bed: readonly number[],
    behind: readonly number[],
    f: number,
    coverage: number,
  ) => {
    const body = vec(
      evaluateKernel(optics, "ashfoxBeerLambertBody", [
        [...bed],
        inScatter,
        [...transmit],
      ]),
    );
    const col = vec(
      evaluateKernel(optics, "ashfoxWaterComposite", [
        [...body],
        reflSky,
        [...transmit],
        f,
        1,
        1,
      ]),
    );
    return vec(
      evaluateKernel(optics, "ashfoxWaterSceneComposite", [
        [...col],
        [...behind],
        coverage,
      ]),
    );
  };
  const exact = (bed: readonly number[], f: number) =>
    bed.map(
      (b, i) =>
        (b * transmit[i]! + inScatter[i]! * (1 - transmit[i]!)) * (1 - f) +
        reflSky[i]! * f,
    );
  const displacedBed = [0.8, 0.5, 0.2];
  const undisplacedBed = [0.1, 0.9, 0.6];
  for (const f of [0, 0.02, 0.4, 0.96]) {
    close(
      shade(displacedBed, undisplacedBed, f, 1),
      exact(displacedBed, f),
      `scene F=${f}`,
    );
    // Missing scene colour: the opaque lit bed colour composites through the same exact kernel.
    const litBed = [0.04, 0.12, 0.1];
    close(shade(litBed, litBed, f, 1), exact(litBed, f), `opaque bed F=${f}`);
  }
  const partial = shade(displacedBed, undisplacedBed, 0.4, 0.6);
  close(
    partial,
    exact(displacedBed, 0.4).map((c, i) => c * 0.6 + undisplacedBed[i]! * 0.4),
    "underwater coverage reveals the undisplaced scene",
  );
  const white = shade([1, 1, 1], [1, 1, 1], 0, 1);
  assert.ok(
    white[0]! < white[2]! - 0.1,
    `per-channel extinction, not a scalar: ${white}`,
  );

  // Overlap: nearer and farther water surfaces over one opaque pixel, drawn in either order through
  // the parsed blend/depth state. The scene is captured before water, so the closest surface wins.
  const near = { z: 0.3, rgb: shade(displacedBed, undisplacedBed, 0.4, 1) };
  const far = { z: 0.7, rgb: shade(undisplacedBed, undisplacedBed, 0.02, 1) };
  for (const state of states) {
    for (const order of [
      [near, far],
      [far, near],
    ]) {
      const px = order.reduce(
        (acc, draw) =>
          draw.z <= acc.z
            ? {
                z: state.zWrite ? draw.z : acc.z,
                rgb: state.blendOff ? draw.rgb : acc.rgb,
              }
            : acc,
        { z: 1, rgb: undisplacedBed as readonly number[] },
      );
      close(px.rgb, near.rgb, `${state.frag} closest water surface wins`);
    }
  }
}

// 9. Unity requests the URP camera opaque texture and degrades once, loudly, when it is missing.
{
  const cs = readRepo("library/sdk/unity/adapters/v6/AdapterV6.cs");
  const body = (name: string): string => {
    const start = cs.search(
      new RegExp(`private (?:static )?\\w+ ${name}\\(\\)`),
    );
    assert.ok(start > 0, `${name} declared`);
    return cs.slice(start, cs.indexOf("\n        }\n", start));
  };
  const flag = body("WaterSceneColorFlag");
  assert.match(
    flag,
    /currentRenderPipeline == null\) return 1f;/,
    "Built-in uses the GrabPass",
  );
  assert.match(
    flag,
    /if \(configured < 0 && !_waterSceneColorWarned\)\s*\{\s*_waterSceneColorWarned = true;\s*Debug\.LogWarning\("Ashfox: water needs the URP camera opaque texture/,
  );
  assert.equal(flag.match(/Debug\.Log/g)?.length, 1, "one diagnostic");
  const require = body("RequireUrpCameraColorTextures");
  assert.match(require, /GetProperty\("requiresColorTexture"\)/);
  assert.match(require, /prop\.SetValue\(data, true\);/);
  assert.match(
    require,
    /var cams = new Camera\[count\];\s*count = Camera\.GetAllCameras\(cams\);/,
  );
}
