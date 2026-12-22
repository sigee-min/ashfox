#!/usr/bin/env node
/**
 * Deterministic art-direction look adjustment audit (epic #3502, issues #3596, #3607).
 *
 * Inventories tracked DSL recipes, std modules, compiler, texture/PBR bakers,
 * glTF exporters, asset-build game/preview paths, manifest defaults, shader-core
 * sources, generated shaders, Three.js SDK, Render Core, Bevy Rust/WGSL SDK,
 * and read-only client files. Folds arithmetic expressions through one canonical
 * parenthesis-safe evaluator, verifies emitted shader-core blocks for drift,
 * detects dead shader bindings and unconsumed look wire keys with reachability
 * evidence, partitions findings by #3502 workstreams, and flags uncovered paths.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitShaderCore } from '../../packages/library/sdk/shader-core/emit.ts';
import { emitSunVisibilityShader } from '../../packages/library/sdk/shader-core/sunVisibility/emit.ts';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const TEXT_EXTS = new Set([
  '.ashfox',
  '.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.glsl',
  '.wgsl',
  '.gdshader',
  '.shader',
  '.hlsl',
  '.cginc',
  '.rs',
  '.json',
]);

const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', 'dist', 'target', 'build']);

const DOMAIN_RULES = [
  ['shader_core', /^packages\/library\/sdk\/shader-core\/.+\.(glsl|ts)$/],
  [
    'generated_shader',
    /^packages\/library\/sdk\/(three|godot|unity|bevy)\/.+\.(glsl|wgsl|gdshader|shader|hlsl|cginc)$/,
  ],
  ['bevy_sdk', /^packages\/library\/sdk\/bevy\/.+\.(rs|wgsl)$/],
  ['three_sdk', /^(packages\/library\/sdk\/three|packages\/render-core\/src)\/.+\.(ts|js)$/],
  ['manifest', /^(packages\/library\/sdk\/spec|packages\/engine-core\/src\/sdk)\/.+\.(ts|js)$/],
  [
    'std_recipe',
    /^packages\/library\/std\/(world\/surface|structure\/surface|core\/look)\/.+\.ashfox$/,
  ],
  ['dsl', /^(packages\/library\/std|docs\/showcase)\/.+\.ashfox$/],
  ['texture_baker', /^packages\/engine-core\/src\/textures\/.+\.(ts|js)$/],
  ['exporter', /^packages\/engine-core\/src\/export\/.+\.(ts|js)$/],
  ['compiler', /^packages\/engine-core\/src\/compiler\/.+\.(ts|js)$/],
  ['asset_build', /^packages\/asset-build\/src\/(packs|bundle\/delivery)\/.+\.(ts|js)$/],
  ['preview', /^scripts\/(landing\/build|preview)\/.+\.(js|mjs)$/],
  [
    'client_readonly',
    /^(apps\/site\/src|scripts\/landing\/viewer|scripts\/docs\/web-game)\/.+\.(ts|js|mjs)$/,
  ],
];

const EXPECTED_RENDER_ROOTS = [
  /^packages\/library\/sdk\/(three|bevy|shader-core|spec)\/.+\.(glsl|wgsl|gdshader|shader|hlsl|cginc|rs|ts|js)$/,
  /^packages\/engine-core\/src\/textures\/.+\.(ts|js)$/,
  /^packages\/render-core\/src\/.+\.(ts|js)$/,
];

const DOMAIN_STAGE = {
  std_recipe: 'authoring',
  dsl: 'authoring',
  compiler: 'compile',
  texture_baker: 'texture_bake',
  exporter: 'export',
  asset_build: 'export',
  manifest: 'wire',
  shader_core: 'shader_core',
  generated_shader: 'shader_gen',
  three_sdk: 'runtime_bind',
  bevy_sdk: 'runtime_bind',
  preview: 'client_preview',
  client_readonly: 'client_preview',
};

const ENGINE_DIALECTS = {
  three: 'glsl',
  godot: 'gdshader',
  unity: 'hlsl',
};

// Ordered #3502 workstream and deletion ownership (most specific rules first).
const WORKSTREAM_RULES = [
  {
    workstream: 'audit',
    owner: 'A2',
    ownerIssue: '#3596',
    patterns: [/^scripts\/art-direction\//, /^docs\/architecture\/art-direction\.md$/],
  },
  {
    workstream: 'contract',
    owner: 'B2',
    ownerIssue: '#3597',
    patterns: [
      /^packages\/library\/sdk\/spec\/artDirection\.ts$/,
      /^packages\/library\/sdk\/bevy\/look\/src\/art_direction\.rs$/,
    ],
  },
  {
    workstream: 'contact',
    owner: 'G',
    ownerIssue: '#3598',
    patterns: [
      /^packages\/engine-core\/src\/compiler\/structure\/interior\/(contactAo|mesh)\.ts$/,
      /^packages\/engine-core\/src\/compiler\/structure\/mesh\/(greedyMesh|lightBake|lighting)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/(worldArchTrims|worldGreedyFace|worldLightBake|worldSubVoxel|worldTerrainAo)\.ts$/,
    ],
  },
  {
    workstream: 'weathering',
    owner: 'H',
    ownerIssue: '#3599',
    patterns: [
      /^packages\/engine-core\/src\/compiler\/structure\/mesh\/atlasTiles\.ts$/,
      /^packages\/engine-core\/src\/compiler\/structure\/weather\//,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/pcg\/(pyramid|seams|weathering)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/worldSurfaceTable\.ts$/,
    ],
  },
  {
    workstream: 'material',
    owner: 'D2',
    ownerIssue: '#3600',
    patterns: [
      /^packages\/library\/std\/(world|structure)\/surface\//,
      /^packages\/library\/sdk\/spec\/surface\.ts$/,
      /^packages\/engine-core\/src\/textures\/(surface|textureRecipe|procedural|shape)\//,
      /^packages\/engine-core\/src\/textures\/(colorSpace|oklch|paletteRamp|normalMap|curvature|vertexColor|color|faceOpacity|limits|pixelfont)\.ts$/,
      /^packages\/engine-core\/src\/compiler\/program\/asset\/texturePbr\.ts$/,
      /^packages\/engine-core\/src\/compiler\/structure\/mesh\/atlasSheet\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/worldAtlas(Custom|Spec)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/material\/(material|textureCompile)\.ts$/,
      /^packages\/library\/std\/(?!core\/look\/presets\.ashfox$).+\.ashfox$/,
      /^docs\/showcase\/.+\.ashfox$/,
    ],
  },
  {
    workstream: 'transport',
    owner: 'E',
    ownerIssue: '#3507',
    patterns: [
      /^packages\/library\/sdk\/spec\/(gameManifest|gameNested|worldManifest|worldWire|atlasMips)\.ts$/,
      /^packages\/engine-core\/src\/sdk\/gameManifest\.ts$/,
      /^packages\/engine-core\/src\/textures\/atlas\//,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/material\/(atlasPack|megaAtlas|textures)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/structure\/(structureAtlas|structureMat)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/pcg\/(?!sidecars\.ts$)/,
      /^packages\/asset-build\/src\/(packs|bundle\/delivery)\//,
      /^packages\/library\/sdk\/three\/adapters\/v185\/(previewAtlas|materialHookAdapter|terrainArrays)\.ts$/,
      /^packages\/library\/sdk\/three\/core\/(assets|worldWaterPom|runtime|types|glbPrepare)\.ts$/,
      /^packages\/render-core\/src\/(glbLoad|diorama)\.ts$/,
      /^packages\/library\/sdk\/bevy\/foundation\//,
      /^packages\/library\/sdk\/bevy\/src\/materials\.rs$/,
      /^scripts\/landing\/build\/(previewAtlas|atlasTool)\.js$/,
    ],
  },
  {
    workstream: 'atmosphere',
    owner: 'F',
    ownerIssue: '#3508',
    patterns: [
      /^packages\/library\/std\/core\/look\/presets\.ashfox$/,
      /^packages\/library\/sdk\/spec\/(look|lookWire|lookAtmosphere|atmo|timeStages|post|wetness|water|waterWire|ambient|ambience|ambienceWire|ambientWire)\.ts$/,
      /^packages\/library\/sdk\/spec\/voxelGi\//,
      /^packages\/library\/sdk\/shader-core\//,
      /^packages\/library\/sdk\/(three|godot|unity|bevy)\/.+\.(glsl|wgsl|gdshader|shader|hlsl|cginc)$/,
      /^packages\/library\/sdk\/three\/core\/(worldAtmo|worldAtmoMath|worldAtmoMaterials|worldLights|post|postGbuffer|worldWaterMount|worldWater|worldWeather|worldPointShadows|worldVehicles|cloudVolume|world|lampHaze|depthSurface|sunVisibility|voxelGi|atlasPom)/,
      /^packages\/library\/sdk\/three\/core\/(post|voxelGi)\//,
      /^packages\/render-core\/src\/(lookPost|viewportEnvironment|worldRender)\.ts$/,
      /^packages\/library\/sdk\/bevy\/look\//,
      /^packages\/library\/sdk\/bevy\/examples\/world\.rs$/,
      /^packages\/engine-core\/src\/compiler\/sprite\/rasterMaterial\.ts$/,
      /^packages\/engine-core\/src\/compiler\/world\/(atmoLook|worldState)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/pcg\/sidecars\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/(worldScatter|worldCanopy|worldWindowLod)\.ts$/,
    ],
  },
  {
    workstream: 'client_readonly',
    owner: 'client_readonly',
    ownerIssue: '#3572',
    patterns: [/^apps\/site\/src\//, /^scripts\/landing\/viewer\//, /^scripts\/docs\/web-game\//],
  },
];

const STANDARD_CONSTANTS = [
  { value: 0.04045, label: 'IEC 61966-2-1 sRGB decode threshold' },
  { value: 0.0031308, label: 'IEC 61966-2-1 sRGB encode threshold' },
  { value: 12.92, label: 'IEC 61966-2-1 linear slope' },
  { value: 1.055, label: 'IEC 61966-2-1 curve scale' },
  { value: 0.055, label: 'IEC 61966-2-1 curve offset' },
  { value: 2.4, label: 'IEC 61966-2-1 transfer exponent' },
  { value: 1 / 2.4, label: 'IEC 61966-2-1 inverse transfer exponent' },
  { value: 0.2126, label: 'ITU-R BT.709 red luminance weight' },
  { value: 0.7152, label: 'ITU-R BT.709 green luminance weight' },
  { value: 0.0722, label: 'ITU-R BT.709 blue luminance weight' },
  { value: 0.04, label: 'Dielectric F0 (IOR 1.5)' },
  { value: 0.0203732, label: 'Water dielectric F0 (IOR 1.333)' },
  { value: 1.333, label: 'Water index of refraction' },
  { value: 0.0596831, label: 'Rayleigh phase 3/(16*pi)' },
  { value: 0.1193662, label: 'Mie phase 3/(8*pi)' },
  { value: Math.PI, label: 'Math constant pi' },
  { value: 255, label: '8-bit unsigned channel scale' },
];

// Semantic (non-path) rules separating non-look homonyms from artistic look adjustments.
const NON_LOOK_HOMONYM_RULES = [
  {
    category: 'albedo',
    re: /\bseam\s*=\s*[^;]*%/,
    label: 'non-look geometry: integer tile/plank grid offset (modulo seam index)',
  },
  {
    category: 'albedo',
    re: /\bsmoothstep\s*\([^)]*radius/,
    label: 'non-look geometry: spatial terrain heightfield smoothstep ramp',
  },
  {
    category: 'tone_response',
    re: /\bdrainage\w*|\bflowFlux\b/,
    label: 'non-look hydrology: terrain slope (grade) driving drainage flow',
  },
  {
    category: 'smoothness',
    re: /\bMath\.sin\s*\([^)]*\)\s*\*\s*Math\.cos\s*\([^)]*\)\s*\*\s*roughness\b/,
    label: 'non-look geometry: procedural vault height perturbation amplitude',
  },
];

const CATEGORY_META = {
  tint: {
    re: /\b(tint|warmth|shiftRgbWarmth|ironHalo|grade_warm|grade_cool|gradeTint)\b/i,
    inputUnit: 'rgb_multiplier',
    outputUnit: 'rgb_multiplier',
    colorSpace: 'linear',
  },
  albedo: {
    re: /\b(albedo|seam|mortar|woodRgb|stoneRgb|brickRgb|baseColor|finalizeRgb|plankTone|planksTone|ramp)\b|\b(sr|sg|sb|mr|mg|mb)\s*=\s*|c0\[/i,
    inputUnit: 'linear_reflectance',
    outputUnit: 'linear_reflectance',
    colorSpace: 'linear',
  },
  contrast: {
    re: /\b(contrast|cloud_contrast|grainRelief|toneT|latewood|chamfer)\b/i,
    inputUnit: 'ratio',
    outputUnit: 'ratio',
    colorSpace: 'linear',
  },
  saturation: {
    re: /\b(saturat(e|ion)|chroma|desaturat\w*)\b/i,
    inputUnit: 'ratio',
    outputUnit: 'ratio',
    colorSpace: 'linear',
  },
  transfer_gamma: {
    re: /\b(srgb|gamma|linear_rgb_to_luma|ashfoxPostLuma|luma|transfer|SRGB_BYTE|decodeSrgb|encodeSrgb)\b/i,
    inputUnit: 'normalized_signal',
    outputUnit: 'normalized_signal',
    colorSpace: 'srgb_to_linear',
  },
  exposure: {
    re: /\b(exposure|ev100|exposure_ev|exposureEv|BASE_EXPOSURE_EV100)\b/i,
    inputUnit: 'ev_stops',
    outputUnit: 'ev100',
    colorSpace: 'linear_radiance',
  },
  ao: {
    re: /\b(ao|gtao|occlusion|subMix|skyAccess|contactAo)\b/i,
    inputUnit: 'visibility_ratio',
    outputUnit: 'visibility_ratio',
    colorSpace: 'linear',
  },
  coat: {
    re: /\b(clearcoat|coat|clearcoatRoughness|puddleAffinity|porosity)\b/i,
    inputUnit: 'fraction_0_1',
    outputUnit: 'fraction_0_1',
    colorSpace: 'linear_data',
  },
  smoothness: {
    re: /\b(roughness|smoothness|seamR|woodR|mortarR|stoneR|brickR|microRoughness|gloss)\b/i,
    inputUnit: 'perceptual_roughness',
    outputUnit: 'perceptual_roughness',
    colorSpace: 'linear_data',
  },
  fog: {
    re: /\b(fog|fog_density|fogDensity|fogColor|fog_height_falloff|heightFalloff|urban_scale|rain_haze|mist|aerial|extinction)\b/i,
    inputUnit: 'per_meter',
    outputUnit: 'optical_depth',
    colorSpace: 'linear_radiance',
  },
  emission: {
    re: /\b(emissive|emission|night_emissive_gain|nightEmissiveGain|EMISSIVE_\w+_GAIN|stage_gain|lantern)\b/i,
    inputUnit: 'luminance_gain',
    outputUnit: 'cd_per_m2',
    colorSpace: 'linear_radiance',
  },
  bounce: {
    re: /\b(bounce|sky_bounce|ground_bounce|ambient_r|ambient_g|ambient_b|ambientRgb|env_intensity|WORLD_SCENE_ENV_BASE|NIGHT_FILL_RATIO|NIGHT_MOON_KEY_BOOST|TWILIGHT_KEY_BOOST|sun_rain_scale|stage_scale)\b/i,
    inputUnit: 'irradiance_ratio',
    outputUnit: 'cd_per_m2',
    colorSpace: 'linear_radiance',
  },
  bloom: {
    re: /\b(bloom|halo|mie_halo|mieHalo|alpenglow|horizon_glow)\b/i,
    inputUnit: 'radiance_threshold',
    outputUnit: 'linear_radiance',
    colorSpace: 'linear_radiance',
  },
  tone_response: {
    re: /\b(tonemap|toneMapping|AcesFitted|aces|filmic|grade|filmGrade|whitePoint)\b/i,
    inputUnit: 'linear_hdr',
    outputUnit: 'display_sdr',
    colorSpace: 'linear_to_display',
  },
};

const LOOK_SIGNAL_RE = new RegExp(
  Object.values(CATEGORY_META)
    .map((m) => m.re.source)
    .join('|'),
  'i',
);

const STAGE_RE =
  /\b(CANONICAL_STAGES|URBAN_STAGE_OVERRIDES|LookStage::\w+|stage_scale|gain_scale|is_night|twilightness|golden_hour|night_emissive_gain|NIGHT_FILL_RATIO|NIGHT_MOON_KEY_BOOST|TWILIGHT_KEY_BOOST|EMISSIVE_\w+_GAIN)\b/;

const STANDARD_HELPER_RE =
  /\b(srgbChannelToLinear|linearChannelToSrgb|srgb_bytes_to_linear|linear_rgb_to_luma|ashfoxPostLuma|ashfoxPostWaterFresnel)\b/;

const DEFAULT_RE = /\bDEFAULT_[A-Z0-9_]+\b|\?\?\s*[-+]?\d/;

const GENERATED_START_RE = /^\s*\/\/\s*@ashfox:generated-start\s+(\S+)\s*$/;
const GENERATED_END_RE = /^\s*\/\/\s*@ashfox:generated-end\s+(\S+)\s*$/;
const SUN_VIS_EMITTED_RE =
  /^\s*\/\/\s*Emitted from packages\/library\/sdk\/shader-core\/sunVisibility\/sunVisibility\.core\.glsl \((glsl|gdshader|hlsl)\);/;

const DYNAMIC_BINDING_RE = /\bgetUniformLocation\b|uniforms\s*\[|##|\breflect\b/;
const WIRE_SPEC_RE =
  /^packages\/library\/sdk\/spec\/(artDirection|lookWire|ambienceWire|ambientWire|waterWire)\.ts$/;
const TEST_FILE_RE = /(?:^|\/)tests\/|\.test\.(ts|js|mjs)$/;

const toPosix = (p) => p.split(path.sep).join('/');

const stripComments = (text, { nested = false, strings = false } = {}) => {
  if (!nested && !strings) {
    return text
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
  }
  const parts = [];
  let i = 0;
  let blockDepth = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (blockDepth > 0) {
      if (nested && ch === '/' && next === '*') {
        blockDepth += 1;
        parts.push('  ');
        i += 2;
      } else if (ch === '*' && next === '/') {
        blockDepth -= 1;
        parts.push('  ');
        i += 2;
      } else {
        parts.push(ch === '\n' ? '\n' : ' ');
        i += 1;
      }
    } else if (quote !== null) {
      if (ch === '\\' && i + 1 < text.length) {
        parts.push(ch, next);
        i += 2;
      } else {
        parts.push(ch);
        if (ch === quote) quote = null;
        i += 1;
      }
    } else if (strings && (ch === "'" || ch === '"' || ch === '`')) {
      quote = ch;
      parts.push(ch);
      i += 1;
    } else if (ch === '/' && next === '/') {
      const start = i;
      while (i < text.length && text[i] !== '\n') i += 1;
      parts.push(' '.repeat(i - start));
    } else if (ch === '/' && next === '*') {
      blockDepth = 1;
      parts.push('  ');
      i += 2;
    } else {
      parts.push(ch);
      i += 1;
    }
  }
  return parts.join('');
};

const maskPreprocessor = (text) =>
  text.replace(/^[ \t]*#(?:[^\n\\]|\\[\s\S])*$/gm, (m) => m.replace(/[^\n]/g, ' '));

const classifyDomain = (rel) => {
  for (const [domain, re] of DOMAIN_RULES) {
    if (re.test(rel)) return domain;
  }
  return null;
};

const classifyOwnership = (rel) => {
  for (const rule of WORKSTREAM_RULES) {
    if (rule.patterns.some((re) => re.test(rel))) {
      return { workstream: rule.workstream, owner: rule.owner, ownerIssue: rule.ownerIssue };
    }
  }
  return { workstream: 'unresolved', owner: 'unresolved', ownerIssue: null };
};

const isUncoveredRenderPath = (rel) =>
  !TEST_FILE_RE.test(rel) &&
  classifyDomain(rel) === null &&
  EXPECTED_RENDER_ROOTS.some((re) => re.test(rel));

const matchNonLookHomonym = (category, codeLine) =>
  NON_LOOK_HOMONYM_RULES.find((r) => r.category === category && r.re.test(codeLine))?.label ?? null;

const matchStandardConstant = (num) => {
  if (!Number.isFinite(num)) return null;
  for (const entry of STANDARD_CONSTANTS) {
    const tol = Math.max(1e-5, Math.abs(entry.value) * 1e-5);
    if (Math.abs(num - entry.value) <= tol) return entry.label;
  }
  return null;
};

const listRepoFiles = (root) => {
  if (fs.existsSync(path.join(root, '.git'))) {
    const out = execFileSync('git', ['ls-files'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    return out
      .split('\n')
      .map((line) => toPosix(line.trim()))
      .filter((rel) => rel.length > 0 && TEXT_EXTS.has(path.posix.extname(rel)))
      .sort();
  }
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && TEXT_EXTS.has(path.extname(entry.name))) {
        files.push(toPosix(path.relative(root, abs)));
      }
    }
  };
  walk(root);
  return files.sort();
};

const tokenizeExpr = (expr) => {
  const tokens = [];
  const re = /\s*(?:(\d+(?:\.\d+)?(?:e[-+]?\d+)?)|([A-Za-z_$][A-Za-z0-9_$:]*)|([()+\-*/]))/gi;
  let cursor = 0;
  while (cursor < expr.length) {
    re.lastIndex = cursor;
    const m = re.exec(expr);
    if (!m || m.index !== cursor) return null;
    if (m[1] !== undefined) {
      tokens.push({ type: 'num', value: Number(m[1]), isFloat: /[.eE]/.test(m[1]) });
    } else if (m[2] !== undefined) {
      tokens.push({ type: 'id', value: m[2] });
    } else {
      tokens.push({ type: 'op', value: m[3] });
    }
    cursor = re.lastIndex;
  }
  return tokens;
};

const UNRESOLVED_SEMANTIC_REASONS = new Set([
  'zero_denominator',
  'non_finite',
  'unsupported_cast',
  'cast_overflow',
  'integer_overflow',
  'type_mismatch',
  'invalid_unary_op',
  'cycle',
]);

const isFloatType = (type) => type === 'f32' || type === 'f64';

const applyCast = (value, target) => {
  if (!Number.isFinite(value)) return { value: null, type: null, reason: 'non_finite' };
  if (target === 'f64') return { value: value || 0, type: 'f64', isFloat: true };
  if (target === 'f32') {
    const rounded = Math.fround(value);
    return Number.isFinite(rounded)
      ? { value: rounded || 0, type: 'f32', isFloat: true }
      : { value: null, type: null, reason: 'cast_overflow' };
  }
  if (target === 'u32') {
    if (value < 0 || value > 0xffffffff) {
      return { value: null, type: null, reason: 'cast_overflow' };
    }
    return { value: Math.trunc(value) || 0, type: 'u32', isFloat: false };
  }
  if (target === 'i32') {
    if (value < -0x80000000 || value > 0x7fffffff) {
      return { value: null, type: null, reason: 'cast_overflow' };
    }
    return { value: Math.trunc(value) || 0, type: 'i32', isFloat: false };
  }
  return { value: null, type: null, reason: 'unsupported_cast' };
};

const coerceOperand = (operand, target, fail) => {
  if (operand.type === target) return operand;
  if (operand.type !== null) return fail('type_mismatch');
  if (isFloatType(target) !== operand.isFloat) return fail('type_mismatch');
  if (!isFloatType(target) && !Number.isInteger(operand.value)) return fail('type_mismatch');
  const cast = applyCast(operand.value, target);
  if (cast.value === null) return fail(cast.reason ?? 'unsupported_cast');
  return cast;
};

const applyBinary = (op, rawLeft, rawRight, fail) => {
  const target = rawLeft.type ?? rawRight.type;
  if (target === null) {
    if (op === '/' && rawRight.value === 0) return fail('zero_denominator');
    const lv = rawLeft.value;
    const rv = rawRight.value;
    const res = op === '+' ? lv + rv : op === '-' ? lv - rv : op === '*' ? lv * rv : lv / rv;
    if (!Number.isFinite(res)) return fail('non_finite');
    return {
      value: res || 0,
      type: null,
      isFloat: rawLeft.isFloat || rawRight.isFloat || (op === '/' && !Number.isInteger(res)),
    };
  }
  const left = coerceOperand(rawLeft, target, fail);
  if (left === null) return null;
  const right = coerceOperand(rawRight, target, fail);
  if (right === null) return null;
  const lv = left.value;
  const rv = right.value;
  if (op === '/' && rv === 0) return fail('zero_denominator');
  if (target === 'i32' && op === '/' && lv === -0x80000000 && rv === -1) {
    return fail('integer_overflow');
  }
  const raw = op === '+' ? lv + rv : op === '-' ? lv - rv : op === '*' ? lv * rv : lv / rv;
  if (target === 'f32') {
    const res = Math.fround(raw);
    if (!Number.isFinite(res)) return fail('cast_overflow');
    return { value: res || 0, type: 'f32', isFloat: true };
  }
  if (target === 'f64') {
    if (!Number.isFinite(raw)) return fail('non_finite');
    return { value: raw || 0, type: 'f64', isFloat: true };
  }
  const res = op === '/' ? Math.trunc(raw) : raw;
  const min = target === 'u32' ? 0 : -0x80000000;
  const max = target === 'u32' ? 0xffffffff : 0x7fffffff;
  if (!Number.isFinite(res) || res < min || res > max) return fail('integer_overflow');
  return { value: res || 0, type: target, isFloat: false };
};

const evalTypedExpr = (expr, env = new Map(), visiting = new Set()) => {
  const cleaned = expr.trim().replace(/\bMath\.PI\b|\bPI\b/g, String(Math.PI));
  const tokens = tokenizeExpr(cleaned);
  if (!tokens || tokens.length === 0) {
    return { value: null, type: null, isFloat: false, refs: [], hops: 0, reason: 'syntax' };
  }
  let idx = 0;
  const refs = [];
  let maxHops = 0;
  let failReason = null;

  const fail = (reason) => {
    if (!failReason) failReason = reason;
    return null;
  };
  const peek = () => tokens[idx];
  const eat = () => tokens[idx++];

  const parsePrimary = () => {
    const tok = peek();
    if (!tok) return fail('syntax');
    if (tok.type === 'num') {
      eat();
      return { value: tok.value, type: null, isFloat: tok.isFloat };
    }
    if (tok.type === 'op' && tok.value === '(') {
      eat();
      const inner = parseAdd();
      if (peek()?.value !== ')') return fail('syntax');
      eat();
      return inner;
    }
    if (tok.type === 'id') {
      eat();
      const name = tok.value;
      if (name === 'std::f64::consts::PI') {
        return { value: Math.PI, type: 'f64', isFloat: true };
      }
      if (name === 'f64::from' && peek()?.value === '(') {
        eat();
        const inner = parseAdd();
        if (peek()?.value !== ')') return fail('syntax');
        eat();
        if (inner === null) return null;
        const cast = applyCast(inner.value, 'f64');
        return cast.value === null ? fail(cast.reason ?? 'non_finite') : cast;
      }
      if (visiting.has(name)) return fail('cycle');
      if (!env.has(name)) return fail('unknown_symbol');
      visiting.add(name);
      const sub = evalTypedExpr(env.get(name).expr, env, visiting);
      visiting.delete(name);
      refs.push(name, ...sub.refs);
      maxHops = Math.max(maxHops, sub.hops + 1);
      if (sub.value === null) return fail(sub.reason ?? 'unknown_symbol');
      return { value: sub.value, type: sub.type, isFloat: sub.isFloat };
    }
    return fail('syntax');
  };

  const parseUnary = () => {
    const tok = peek();
    if (tok?.type === 'op' && (tok.value === '-' || tok.value === '+')) {
      eat();
      const v = parseUnary();
      if (v === null) return null;
      if (tok.value === '+') return v;
      if (v.type === 'u32') return fail('invalid_unary_op');
      if (v.type === 'i32' && v.value === -0x80000000) return fail('integer_overflow');
      return { value: -v.value || 0, type: v.type, isFloat: v.isFloat };
    }
    return parsePrimary();
  };

  const parseCast = () => {
    let val = parseUnary();
    if (val === null) return null;
    while (peek()?.type === 'id' && peek().value === 'as') {
      eat();
      const target = peek();
      if (!target || target.type !== 'id') return fail('syntax');
      eat();
      const cast = applyCast(val.value, target.value);
      if (cast.value === null) return fail(cast.reason ?? 'unsupported_cast');
      val = cast;
    }
    return val;
  };

  const parseMul = () => {
    let left = parseCast();
    if (left === null) return null;
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/')) {
      const op = eat().value;
      const right = parseCast();
      if (right === null) return null;
      left = applyBinary(op, left, right, fail);
      if (left === null) return null;
    }
    return left;
  };

  const parseAdd = () => {
    let left = parseMul();
    if (left === null) return null;
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = eat().value;
      const right = parseMul();
      if (right === null) return null;
      left = applyBinary(op, left, right, fail);
      if (left === null) return null;
    }
    return left;
  };

  const result = parseAdd();
  if (result === null || idx !== tokens.length || !Number.isFinite(result.value)) {
    return {
      value: null,
      type: null,
      isFloat: false,
      refs: [...new Set(refs)],
      hops: maxHops,
      reason: failReason ?? (result && !Number.isFinite(result.value) ? 'non_finite' : 'syntax'),
    };
  }
  return {
    value: result.type === null ? Math.round(result.value * 1e7) / 1e7 || 0 : result.value || 0,
    type: result.type,
    isFloat: result.isFloat,
    refs: [...new Set(refs)],
    hops: maxHops,
  };
};

/**
 * Canonical parenthesis-safe typed arithmetic evaluator.
 * Never strips parentheses, erases numeric casts, drops intermediate types,
 * skips unknown operands, or fabricates values on zero denominators.
 */
export const foldExpr = (expr, env = new Map(), visiting = new Set()) => {
  const { value, type, refs, hops, reason } = evalTypedExpr(expr, env, visiting);
  return reason === undefined ? { value, type, refs, hops } : { value, type, refs, hops, reason };
};

const BINDING_PATTERNS = [
  /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=\s*([^;]+);/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Z_][A-Z0-9_]*)\s*:\s*[^=]+\s*=\s*([^;]+);/,
  /^\s*(?:const\s+)?(?:float|int|double)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;]+);/,
  /^\s*#define\s+([A-Za-z_][A-Za-z0-9_]*)\s+([^\n/]+)/,
  /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;{}]+);/,
];

const collectBindings = (lines) => {
  const env = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\/\/.*$/, '');
    for (const re of BINDING_PATTERNS) {
      const m = re.exec(line);
      if (!m) continue;
      const [, name, rawExpr] = m;
      if (!env.has(name)) {
        env.set(name, { expr: rawExpr.trim(), line: i + 1 });
      }
      break;
    }
  }
  return env;
};

const extractCategory = (text) => {
  for (const [category, meta] of Object.entries(CATEGORY_META)) {
    if (meta.re.test(text)) return [category, meta];
  }
  return null;
};

const isCommentLine = (trimmed) =>
  trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');

const extractBalancedRhs = (text) => {
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      if (parenDepth === 0) return text.slice(0, i).trim();
      parenDepth -= 1;
    } else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') {
      if (bracketDepth === 0) return text.slice(0, i).trim();
      bracketDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && (ch === ';' || ch === ',' || ch === '}')) {
      return text.slice(0, i).trim();
    }
  }
  return text.trim();
};

const extractFactorExpr = (line) => {
  const defaultMatch = /\?\?\s*(.+)/.exec(line);
  if (defaultMatch && DEFAULT_RE.test(line)) {
    return { expr: extractBalancedRhs(defaultMatch[1]) };
  }
  const arrowMatch = /=>\s*(.+)/.exec(line);
  if (arrowMatch) return { expr: extractBalancedRhs(arrowMatch[1]) };
  const assignMatch = /(?<![=!<>])=(?![=>])\s*(.+)/.exec(line);
  if (assignMatch) return { expr: extractBalancedRhs(assignMatch[1]) };
  const mulMatch = /\*\s*(.+)/.exec(line);
  if (mulMatch) return { expr: extractBalancedRhs(mulMatch[1]) };
  const colonMatch = /:\s*([-+]?\d+(?:\.\d+)?(?:\s*[*/]\s*[-+]?\d+(?:\.\d+)?)*)/.exec(line);
  if (colonMatch) return { expr: colonMatch[1].trim() };
  return null;
};

const maskBrackets = (text) => {
  let depth = 0;
  let out = '';
  for (const ch of text) {
    if (ch === '[') {
      depth += 1;
      out += ' ';
    } else if (ch === ']' && depth > 0) {
      depth -= 1;
      out += ' ';
    } else {
      out += depth > 0 ? ' ' : ch;
    }
  }
  return out;
};

const extractOpenParenGroup = (text, start) => {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
};

const findNestedMulFactor = (expr, env) => {
  // Never pluck operands from inside a division expression.
  if (/\//.test(expr)) return null;
  const masked = maskBrackets(expr);
  for (const m of masked.matchAll(/\*\s*/g)) {
    const after = m.index + m[0].length;
    const rhs =
      masked[after] === '('
        ? extractOpenParenGroup(masked, after)
        : (/^[A-Za-z0-9_.$]+/.exec(masked.slice(after))?.[0] ?? null);
    if (rhs) {
      const f = foldExpr(rhs, env);
      if (f.value !== null || UNRESOLVED_SEMANTIC_REASONS.has(f.reason)) {
        return { folded: f, usedExpr: rhs.trim() };
      }
    }
  }
  return null;
};

/**
 * Evaluates a candidate expression through `foldExpr`. Only when the top-level
 * expression is a multiplicative chain whose leading factor is an unknown runtime
 * variable (e.g. `c * a * b` or `c * 0.3`) does it isolate the trailing pure
 * multiplicative suffix (`a * b` or `0.3`). Divisions and parenthesized groups
 * are never flattened or partially skipped.
 */
const evaluateLookExpr = (expr, env) => {
  const direct = foldExpr(expr, env);
  if (direct.value !== null || UNRESOLVED_SEMANTIC_REASONS.has(direct.reason)) {
    return { folded: direct, usedExpr: expr };
  }
  const hasDiv = /\//.test(expr);
  const terms = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;
  let hasTopAddSub = false;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;
    else if (parenDepth === 0 && bracketDepth === 0 && (ch === '*' || ch === '/')) {
      terms.push({ op: ch, text: expr.slice(start, i).trim() });
      start = i + 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && (ch === '+' || ch === '-')) {
      hasTopAddSub = true;
    }
  }
  if (!hasDiv && !hasTopAddSub && parenDepth === 0 && bracketDepth === 0 && terms.length > 0) {
    terms.push({ op: null, text: expr.slice(start).trim() });
    // Only peel leading runtime operands connected by `*`, never across `/`.
    for (let i = 1; i < terms.length; i += 1) {
      if (terms[i - 1].op !== '*') break;
      const suffix = terms
        .slice(i)
        .map((t, idx) => (idx === 0 ? t.text : `${terms[i + idx - 1].op} ${t.text}`))
        .join(' ');
      const folded = foldExpr(suffix, env);
      if (folded.value !== null || UNRESOLVED_SEMANTIC_REASONS.has(folded.reason)) {
        return { folded, usedExpr: suffix };
      }
    }
  }
  if (!hasDiv) {
    const nested = findNestedMulFactor(expr, env);
    if (nested) return nested;
  }
  return { folded: direct, usedExpr: expr };
};

const extractSymbol = (line) => {
  const m =
    /(LookStage::[A-Za-z0-9_]+)/.exec(line) ??
    /(?:const|let|static|float|int|double)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line) ??
    /([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\*=|(?<![=!<>])=(?![=>])|:)/.exec(line);
  return m ? m[1] : '<expr>';
};

const isTrivialConstant = (val) =>
  val === 0 || val === 1 || val === -1 || val === 2 || val === 3 || val === 4 || val === 0.5;

const classifyProvenance = ({ rawLine, expr, folded, standardLabel, homonymLabel }) => {
  if (homonymLabel) return { provenance: 'non_look_homonym', disposition: 'keep_standard' };
  if (standardLabel || STANDARD_HELPER_RE.test(rawLine)) {
    return { provenance: 'math_standard', disposition: 'keep_standard' };
  }
  if (STAGE_RE.test(rawLine)) {
    return { provenance: 'stage_override', disposition: 'remove_or_justify' };
  }
  if (DEFAULT_RE.test(rawLine)) {
    return { provenance: 'authored_default', disposition: 'remove_or_justify' };
  }
  if (folded.hops > 0 && /[*\/]/.test(expr)) {
    return { provenance: 'artistic_composed', disposition: 'remove_or_justify' };
  }
  if (folded.hops > 0) return { provenance: 'artistic_alias', disposition: 'remove_or_justify' };
  if (/[*\/]/.test(expr) && folded.value !== null) {
    return { provenance: 'artistic_composed', disposition: 'remove_or_justify' };
  }
  return { provenance: 'artistic_inline', disposition: 'remove_or_justify' };
};

const makeFinding = ({
  rel,
  line,
  symbol,
  category,
  domain,
  expression,
  foldedValue = null,
  inputUnit,
  outputUnit,
  colorSpace,
  provenance,
  aliasChain = [],
  standardNote,
  consumers = [],
  disposition,
  evidence,
}) => {
  const ownership = classifyOwnership(rel);
  const keepNone = provenance === 'math_standard' || provenance === 'non_look_homonym';
  return {
    path: rel,
    line,
    symbol,
    category,
    domain,
    workstream: keepNone ? 'none' : ownership.workstream,
    stage: DOMAIN_STAGE[domain] ?? 'unknown',
    producer: aliasChain.length > 0 ? `${rel}:${aliasChain[0]}` : `${rel}:${symbol}`,
    expression,
    foldedValue,
    inputUnit,
    outputUnit,
    colorSpace,
    provenance,
    aliasChain,
    standardNote,
    consumers,
    disposition,
    owner: keepNone ? 'none' : ownership.owner,
    ownerIssue: keepNone ? null : ownership.ownerIssue,
    evidence,
  };
};

const scanSourceLines = (rel, domain, text) => {
  const lines = text.split('\n');
  const env = collectBindings(lines);
  const findings = [];
  let designName = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || isCommentLine(trimmed)) continue;
    const codeLine = rawLine.replace(/\/\/.*$/, '');
    const designMatch = /export\s+design\s+([A-Za-z0-9_]+)/.exec(trimmed);
    if (designMatch) designName = designMatch[1];
    if (trimmed === '}') designName = null;

    if (!LOOK_SIGNAL_RE.test(codeLine) && !STAGE_RE.test(codeLine)) continue;
    const catHit = extractCategory(codeLine);
    if (!catHit) continue;
    const [category, meta] = catHit;
    if (/^\s*(import|export\s+type|type|interface)\b/.test(codeLine)) continue;

    const factor = extractFactorExpr(codeLine);
    if (!factor) continue;
    const { folded, usedExpr } = evaluateLookExpr(factor.expr, env);
    const unresolvedSemantic =
      folded.value === null && UNRESOLVED_SEMANTIC_REASONS.has(folded.reason);

    if (
      folded.value === null &&
      !unresolvedSemantic &&
      !STAGE_RE.test(codeLine) &&
      !STANDARD_HELPER_RE.test(codeLine)
    ) {
      continue;
    }
    if (
      folded.value !== null &&
      isTrivialConstant(folded.value) &&
      !STANDARD_HELPER_RE.test(codeLine) &&
      !STAGE_RE.test(codeLine)
    ) {
      continue;
    }

    const homonymLabel = matchNonLookHomonym(category, codeLine);
    const standardLabel =
      !homonymLabel && folded.value !== null ? matchStandardConstant(folded.value) : null;
    const { provenance, disposition } = classifyProvenance({
      rawLine: codeLine,
      expr: usedExpr,
      folded,
      standardLabel,
      homonymLabel,
    });
    const baseSym = extractSymbol(codeLine);
    const symbol = designName ? `${designName}.${baseSym}` : baseSym;
    const evidence =
      homonymLabel ??
      standardLabel ??
      (folded.value === null
        ? `unresolved ${folded.reason ?? 'symbolic'} expression${folded.refs.length > 0 ? ` via alias chain [${folded.refs.join(' -> ')}]` : ''}`
        : folded.refs.length > 0
          ? `folded via alias chain [${folded.refs.join(' -> ')}]`
          : `literal/folded expression ${usedExpr} = ${folded.value}`);

    findings.push(
      makeFinding({
        rel,
        line: i + 1,
        symbol,
        category,
        domain,
        expression: usedExpr,
        foldedValue: folded.value,
        inputUnit: meta.inputUnit,
        outputUnit: meta.outputUnit,
        colorSpace: meta.colorSpace,
        provenance,
        aliasChain: folded.refs,
        standardNote: homonymLabel ?? standardLabel ?? undefined,
        disposition,
        evidence,
      }),
    );
  }
  return findings;
};

const normalizeShaderText = (text) =>
  text
    .split('\n')
    .map((l) => l.replace(/^\s+/, '').replace(/\s+$/, ''))
    .join('\n')
    .trim();

const scanGeneratedShaderBlocks = (root, rel, text) => {
  const mEngine = /^packages\/library\/sdk\/(three|godot|unity)\//.exec(rel);
  if (!mEngine) return [];
  const dialect = ENGINE_DIALECTS[mEngine[1]];
  const findings = [];

  const sunMatch = SUN_VIS_EMITTED_RE.exec(text);
  if (sunMatch) {
    const coreRel = 'packages/library/sdk/shader-core/sunVisibility/sunVisibility.core.glsl';
    const coreAbs = path.join(root, coreRel);
    const drifted =
      !fs.existsSync(coreAbs) ||
      normalizeShaderText(text) !==
        normalizeShaderText(emitSunVisibilityShader(fs.readFileSync(coreAbs, 'utf8'), dialect));
    if (drifted) {
      findings.push(
        makeFinding({
          rel,
          line: 1,
          symbol: '@ashfox:emitted:sunVisibility',
          category: 'tone_response',
          domain: 'generated_shader',
          expression: fs.existsSync(coreAbs)
            ? `drifted from ${coreRel} (${dialect})`
            : `missing ${coreRel}`,
          inputUnit: 'glsl_module',
          outputUnit: dialect,
          colorSpace: 'linear',
          provenance: 'generated_shader',
          aliasChain: [coreRel],
          consumers: [rel],
          disposition: 'fix_drift',
          evidence: `emitSunVisibilityShader mismatch against ${coreRel}`,
        }),
      );
    }
  }

  const lines = text.split('\n');
  let active = null;
  for (let i = 0; i < lines.length; i += 1) {
    const start = GENERATED_START_RE.exec(lines[i]);
    if (start) {
      active = { module: start[1], line: i + 1, body: [] };
      continue;
    }
    const end = GENERATED_END_RE.exec(lines[i]);
    if (end && active) {
      const coreRel = `packages/library/sdk/shader-core/${active.module}.core.glsl`;
      const coreAbs = path.join(root, coreRel);
      const exists = fs.existsSync(coreAbs);
      const drifted =
        !exists ||
        normalizeShaderText(active.body.join('\n')) !==
          normalizeShaderText(
            emitShaderCore(active.module, fs.readFileSync(coreAbs, 'utf8'), dialect),
          );
      if (drifted) {
        findings.push(
          makeFinding({
            rel,
            line: active.line,
            symbol: `@ashfox:generated:${active.module}`,
            category: active.module === 'aerial' ? 'fog' : 'tone_response',
            domain: 'generated_shader',
            expression: exists ? `drifted from ${coreRel} (${dialect})` : `missing ${coreRel}`,
            inputUnit: 'glsl_module',
            outputUnit: dialect,
            colorSpace: 'linear',
            provenance: 'generated_shader',
            aliasChain: [coreRel],
            consumers: [rel],
            disposition: 'fix_drift',
            evidence: exists
              ? `emitShaderCore mismatch against ${coreRel} (${dialect})`
              : `source module ${coreRel} not found`,
          }),
        );
      }
      active = null;
      continue;
    }
    if (active) active.body.push(lines[i]);
  }
  return findings;
};

const GLSL_QUALIFIER_RE =
  /^(?:lowp|mediump|highp|coherent|volatile|restrict|readonly|writeonly|invariant|flat|smooth|noperspective|centroid|sample|precise)$/;
const GLSL_UNIFORM_RE =
  /(?:^|[\n;{}])\s*(?:layout\s*\([^)]*\)\s*)*(?:instance\s+)?\buniform\b\s+([^;{}]+?)\s*;/g;
const WGSL_BINDING_RE =
  /((?:@[A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\)\s*)+)(\bvar(?:\s*<[^>]+>)?\s+)([A-Za-z_][A-Za-z0-9_]*)\s*:/g;
const INJECTION_MARKER_RE =
  /^\s*\/\/\s*@(?:ashfox:)?(?!(?:generated|frag-depth)-(?:start|end)\b|hook\b|section\b|[a-z0-9-]+-end\b)[a-z0-9-]+\s*$/m;
const SHADER_EXTS = new Set(['.glsl', '.wgsl', '.gdshader', '.shader', '.hlsl', '.cginc']);

const lineAtOffset = (text, offset) => {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
};

const splitTopLevel = (text, delim) => {
  const parts = [];
  let paren = 0;
  let bracket = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (paren === 0 && bracket === 0 && ch === delim) {
      parts.push({ text: text.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  parts.push({ text: text.slice(start), offset: start });
  return parts;
};

const extractShaderBindings = (rel, stripped) => {
  const bindings = [];
  const coveredOffsets = new Set();
  const ext = path.posix.extname(rel);
  if (ext === '.wgsl') {
    for (const m of stripped.matchAll(WGSL_BINDING_RE)) {
      const attrs = m[1];
      if (!/@group\s*\([^)]*\)/.test(attrs) || !/@binding\s*\([^)]*\)/.test(attrs)) continue;
      const nameOffset = m.index + m[1].length + m[2].length;
      coveredOffsets.add(m.index);
      bindings.push({
        path: rel,
        name: m[3],
        line: lineAtOffset(stripped, nameOffset),
        kind: 'wgsl_binding',
      });
    }
    const missed = [];
    for (const m of stripped.matchAll(/@(?:group|binding)\s*\([^)]*\)[^;{}]*?\bvar\b/g)) {
      if (!coveredOffsets.has(m.index)) {
        missed.push(lineAtOffset(stripped, m.index));
      }
    }
    return { bindings, missed };
  }

  const code = maskPreprocessor(stripped);
  for (const m of code.matchAll(GLSL_UNIFORM_RE)) {
    const kwOffset = m.index + m[0].search(/\buniform\b/);
    const body = m[1];
    const bodyOffset = m.index + m[0].indexOf(body);
    // Stop before top-level ':' (Godot shader uniform hints).
    const declPart = splitTopLevel(body, ':')[0].text;
    const segments = splitTopLevel(declPart, ',');
    let parsedAny = false;
    for (let si = 0; si < segments.length; si += 1) {
      const beforeInit = splitTopLevel(segments[si].text, '=')[0].text;
      const tokens = [...beforeInit.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)];
      let nameTok = null;
      if (si === 0) {
        let ti = 0;
        while (ti < tokens.length && GLSL_QUALIFIER_RE.test(tokens[ti][0])) ti += 1;
        ti += 1; // type
        while (ti < tokens.length && GLSL_QUALIFIER_RE.test(tokens[ti][0])) ti += 1;
        nameTok = tokens[ti];
      } else {
        nameTok = tokens[0];
      }
      if (!nameTok) continue;
      parsedAny = true;
      const absOffset = bodyOffset + segments[si].offset + nameTok.index;
      bindings.push({
        path: rel,
        name: nameTok[0],
        line: lineAtOffset(code, absOffset),
        kind: 'uniform',
      });
    }
    if (parsedAny) coveredOffsets.add(kwOffset);
  }
  const missed = [];
  for (const m of code.matchAll(/\buniform\b/g)) {
    if (coveredOffsets.has(m.index)) continue;
    // Uniform blocks (`uniform Block { ... }`) are not scalar/sampler bindings.
    const after = code.slice(m.index + m[0].length);
    if (/^\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/.test(after)) continue;
    missed.push(lineAtOffset(code, m.index));
  }
  return { bindings, missed };
};

const countIdent = (text, name) => (text.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length;

const resolveShaderRef = (fromRel, spec, shaderSet) => {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  for (const cand of [base, `${base}.glsl`, `${base}.wgsl`, `${base}.hlsl`, `${base}.cginc`]) {
    if (shaderSet.has(cand)) return cand;
  }
  return null;
};

const addLinkEdge = (links, a, b) => {
  if (a === b) return;
  if (!links.has(a)) links.set(a, new Set());
  if (!links.has(b)) links.set(b, new Set());
  links.get(a).add(b);
  links.get(b).add(a);
};

const collectAdapterShaders = (shaderSet) => {
  const byEngineSub = new Map();
  for (const rel of shaderSet) {
    const m = /^packages\/library\/sdk\/([^/]+)\/adapters\/[^/]+\/(.+)$/.exec(rel);
    if (!m) continue;
    const key = `${m[1]}:${m[2]}`;
    if (!byEngineSub.has(key)) byEngineSub.set(key, []);
    byEngineSub.get(key).push(rel);
  }
  return byEngineSub;
};

const isFunctionArrowBody = (body) =>
  /^\s*(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=>\s*\{/.test(body);

const extractConstBindings = (text) => {
  const bindings = [];
  const declRe = /\b(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*/g;
  for (const m of text.matchAll(declRe)) {
    const start = m.index + m[0].length;
    if (text.startsWith('Object.freeze(', start)) continue;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let end = start;
    for (; end < text.length; end += 1) {
      const ch = text[end];
      if (ch === '(') paren += 1;
      else if (ch === ')') paren -= 1;
      else if (ch === '{') brace += 1;
      else if (ch === '}') brace -= 1;
      else if (ch === '[') bracket += 1;
      else if (ch === ']') bracket -= 1;
      else if (paren === 0 && brace === 0 && bracket === 0 && ch === ';') break;
    }
    const body = text.slice(start, end);
    if (isFunctionArrowBody(body)) continue;
    bindings.push({ name: m[1], body });
  }
  return bindings;
};

const extractBalancedBlocks = (text) => {
  const chunks = extractConstBindings(text).map((b) => b.body);
  const propRe = /\b[A-Za-z_$][A-Za-z0-9_$]*\s*:\s*([^,{};]+(?:\+[^,{};]+)+|`[^`]*`)/g;
  for (const m of text.matchAll(propRe)) chunks.push(m[1]);
  return chunks;
};

const buildShaderLinks = (fileTexts, shaderFiles, entries) => {
  const shaderSet = new Set(shaderFiles);
  const links = new Map();
  const unresolvedIncludes = new Map();
  const adapterShaders = collectAdapterShaders(shaderSet);

  for (const rel of shaderFiles) {
    const stripped = entries.get(rel).stripped;
    for (const m of stripped.matchAll(/^[ \t]*#[ \t]*include[ \t]*([<"])([^>"]+)[>"]/gm)) {
      const delim = m[1];
      const spec = m[2].trim();
      const target = resolveShaderRef(rel, spec, shaderSet);
      if (target) {
        addLinkEdge(links, rel, target);
      } else if (delim === '"') {
        if (!unresolvedIncludes.has(rel)) unresolvedIncludes.set(rel, []);
        unresolvedIncludes.get(rel).push(spec);
      }
    }
  }

  const hostImportRe = /\bimport\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"]([^'"]+)['"]/g;
  const parseSecRe = /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*parseGlslSections\(([^)]+)\)/g;
  const adapterReadRe =
    /\breadSdkAdapterFile\s*\(\s*['"]([^'"]+)['"]\s*,\s*[^,]+,\s*['"]([^'"]+)['"]\s*\)/g;

  for (const [rel, raw] of fileTexts) {
    if (shaderSet.has(rel) || TEST_FILE_RE.test(rel) || !/\.(ts|js|mjs|cjs)$/.test(rel)) continue;
    if (
      !raw.includes('readSdkAdapterFile') &&
      !/\.(glsl|wgsl|gdshader|shader|hlsl|cginc)['"]/.test(raw)
    ) {
      continue;
    }
    const text = stripComments(raw, { strings: true });
    const varToShaders = new Map();
    const bindVar = (id, target) => {
      if (!varToShaders.has(id)) varToShaders.set(id, new Set());
      varToShaders.get(id).add(target);
    };

    for (const m of text.matchAll(hostImportRe)) {
      if (!m[2].startsWith('.')) continue;
      const ext = path.posix.extname(m[2]);
      if (!SHADER_EXTS.has(ext)) continue;
      const target = resolveShaderRef(rel, m[2], shaderSet);
      if (target) bindVar(m[1], target);
    }
    for (const m of text.matchAll(parseSecRe)) {
      const src = m[2].trim();
      for (const target of varToShaders.get(src) ?? []) bindVar(m[1], target);
    }
    const constBindings = extractConstBindings(text);
    for (const { name, body } of constBindings) {
      for (const m of body.matchAll(adapterReadRe)) {
        for (const target of adapterShaders.get(`${m[1]}:${m[2]}`) ?? []) bindVar(name, target);
      }
    }
    if (varToShaders.size === 0) continue;

    // Propagate simple shader-chunk aliases (e.g. `const fog = AERIAL_SECTIONS.fog!`).
    for (let pass = 0; pass < 2; pass += 1) {
      for (const { name, body } of constBindings) {
        for (const [id, targets] of [...varToShaders]) {
          if (id !== name && new RegExp(`\\b${id}\\b`).test(body)) {
            for (const target of targets) bindVar(name, target);
          }
        }
      }
    }

    for (const chunk of extractBalancedBlocks(text)) {
      const touched = new Set();
      for (const [id, targets] of varToShaders) {
        if (new RegExp(`\\b${id}\\b`).test(chunk)) {
          for (const target of targets) touched.add(target);
        }
      }
      for (const m of chunk.matchAll(adapterReadRe)) {
        for (const target of adapterShaders.get(`${m[1]}:${m[2]}`) ?? []) touched.add(target);
      }
      if (touched.size < 2) continue;
      const list = [...touched];
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          addLinkEdge(links, list[i], list[j]);
        }
      }
    }
  }
  return { links, unresolvedIncludes };
};

const buildShaderIndex = (fileTexts, shaderFiles) => {
  const entries = new Map();
  const missedCoverage = [];
  for (const rel of shaderFiles) {
    const raw = fileTexts.get(rel);
    const ext = path.posix.extname(rel);
    const stripped = stripComments(raw, { nested: ext === '.wgsl' });
    const { bindings, missed } = extractShaderBindings(rel, stripped);
    const declCounts = new Map();
    for (const b of bindings) {
      declCounts.set(b.name, (declCounts.get(b.name) ?? 0) + 1);
    }
    if (missed.length > 0) {
      missedCoverage.push(`${rel}:${missed.join(',')}`);
    }
    entries.set(rel, {
      stripped,
      bindings,
      declCounts,
      hasInjectionMarker: INJECTION_MARKER_RE.test(raw),
    });
  }
  const { links, unresolvedIncludes } = buildShaderLinks(fileTexts, shaderFiles, entries);
  return { entries, links, unresolvedIncludes, missedCoverage };
};

const scanDeadBindings = (shaderIndex, fileTexts, shaderFiles) => {
  const findings = [];
  const shaderSet = new Set(shaderFiles);
  const engineGroups = new Map();
  for (const rel of shaderFiles) {
    const engine = /^packages\/library\/sdk\/([^/]+)\//.exec(rel)?.[1] ?? 'other';
    if (!engineGroups.has(engine)) engineGroups.set(engine, []);
    engineGroups.get(engine).push(rel);
  }
  const hostFiles = [];
  for (const f of fileTexts.keys()) {
    if (shaderSet.has(f) || TEST_FILE_RE.test(f)) continue;
    hostFiles.push(f);
  }
  const strippedHostCache = new Map();
  const getStrippedHost = (f) => {
    if (!strippedHostCache.has(f)) {
      strippedHostCache.set(f, stripComments(fileTexts.get(f), { strings: true }));
    }
    return strippedHostCache.get(f);
  };

  for (const rel of shaderFiles) {
    const domain = classifyDomain(rel);
    if (!domain) continue;
    const entry = shaderIndex.entries.get(rel);
    if (entry.bindings.length === 0) continue;
    const engine = /^packages\/library\/sdk\/([^/]+)\//.exec(rel)?.[1] ?? 'other';
    const linkedPeers = [...(shaderIndex.links.get(rel) ?? [])].sort();
    const raw = fileTexts.get(rel);
    const hasDynamic = DYNAMIC_BINDING_RE.test(raw);
    const unresolved = shaderIndex.unresolvedIncludes.get(rel) ?? [];
    const seen = new Set();

    for (const b of entry.bindings) {
      const key = `${b.line}:${b.name}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const selfReads = countIdent(entry.stripped, b.name) - (entry.declCounts.get(b.name) ?? 0);
      if (selfReads > 0) continue;

      let linkedReads = 0;
      for (const peer of linkedPeers) {
        const peerEntry = shaderIndex.entries.get(peer);
        if (!peerEntry) continue;
        linkedReads +=
          countIdent(peerEntry.stripped, b.name) - (peerEntry.declCounts.get(b.name) ?? 0);
        if (linkedReads > 0) break;
      }
      if (linkedReads > 0) continue;

      const identRe = new RegExp(`\\b${b.name}\\b`);
      const hostRefs = [];
      let hostDynamic = false;
      for (const f of hostFiles) {
        if (!identRe.test(fileTexts.get(f))) continue;
        const strippedHost = getStrippedHost(f);
        if (!identRe.test(strippedHost)) continue;
        hostRefs.push(f);
        if (DYNAMIC_BINDING_RE.test(strippedHost)) hostDynamic = true;
      }

      const reasons = [];
      if (hasDynamic || hostDynamic) reasons.push('dynamic/reflection pattern');
      if (entry.hasInjectionMarker) reasons.push('unexpanded host injection marker');
      if (unresolved.length > 0) reasons.push(`unresolved #include (${unresolved.join(', ')})`);
      const uncertain = reasons.length > 0;

      const unlinkedRefs = [];
      for (const peer of engineGroups.get(engine) ?? []) {
        if (peer === rel || linkedPeers.includes(peer)) continue;
        const peerEntry = shaderIndex.entries.get(peer);
        const peerReads =
          countIdent(peerEntry.stripped, b.name) - (peerEntry.declCounts.get(b.name) ?? 0);
        if (peerReads > 0) unlinkedRefs.push(peer);
      }
      const unlinkedNote =
        unlinkedRefs.length > 0
          ? `; unlinked same-name ref(s) in ${unlinkedRefs.slice(0, 3).join(', ')} do not prove liveness`
          : '';
      const linkDesc =
        linkedPeers.length > 0
          ? `${linkedPeers.length} linked shader consumer(s)`
          : '0 linked shader consumers';

      findings.push(
        makeFinding({
          rel,
          line: b.line,
          symbol: b.name,
          category: extractCategory(b.name)?.[0] ?? 'tone_response',
          domain,
          expression: `${b.kind} ${b.name}`,
          inputUnit: b.kind,
          outputUnit: 'shader_read',
          colorSpace: 'linear_data',
          provenance: 'dead_binding',
          consumers: hostRefs.sort().slice(0, 8),
          disposition: uncertain ? 'verify_reachability' : 'remove_dead',
          evidence: uncertain
            ? `0 self reads and 0 reads in ${linkDesc} (host refs: ${hostRefs.length}); ${reasons.join('; ')}${unlinkedNote}`
            : `0 self reads and 0 reads in ${linkDesc} (host refs: ${hostRefs.length}); no dynamic/reflection indirection${unlinkedNote}`,
        }),
      );
    }
  }
  return findings;
};

const scanUnconsumedWire = (fileTexts, allFiles) => {
  const findings = [];
  const specFiles = allFiles.filter((f) => WIRE_SPEC_RE.test(f));
  const nonTestFiles = allFiles.filter((f) => !TEST_FILE_RE.test(f));

  for (const rel of specFiles) {
    const text = fileTexts.get(rel);
    const lines = text.split('\n');
    let activeTable = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/export\s+const\s+[A-Z0-9_]*WIRE[A-Z0-9_]*\s*=/.test(line)) {
        activeTable = true;
        continue;
      }
      if (!activeTable) continue;
      if (/^\s*\}\s*(?:as\s+const|\))?\s*;/.test(line)) {
        activeTable = false;
        continue;
      }
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/.exec(line);
      if (!m) continue;
      const wireKey = m[2];
      const keyRe = new RegExp(`\\b${wireKey}\\b`);
      let hits = 0;
      for (const other of nonTestFiles) {
        if (other === rel) continue;
        if (keyRe.test(fileTexts.get(other))) {
          hits += 1;
          break;
        }
      }
      if (hits > 0) continue;
      findings.push(
        makeFinding({
          rel,
          line: i + 1,
          symbol: wireKey,
          category: extractCategory(wireKey)?.[0] ?? 'tone_response',
          domain: 'manifest',
          expression: `wire field ${wireKey}`,
          inputUnit: 'wire_key',
          outputUnit: 'consumer_read',
          colorSpace: 'linear_data',
          provenance: 'unconsumed_wire',
          disposition: 'remove_dead',
          evidence: `0 references to wire key '${wireKey}' outside ${rel} across ${nonTestFiles.length} non-test files`,
        }),
      );
    }
  }
  return findings;
};

const buildConsumerIndex = (fileTexts, files) => {
  const consumers = new Map();
  const importRe = /(?:from\s+|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
  for (const rel of files) {
    if (!/\.(ts|js|mjs|ashfox)$/.test(rel)) continue;
    const text = fileTexts.get(rel);
    importRe.lastIndex = 0;
    let m;
    while ((m = importRe.exec(text)) !== null) {
      const spec = m[1];
      if (!spec.startsWith('.')) continue;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      for (const candidate of [
        base,
        `${base}.ts`,
        `${base}.js`,
        `${base}.ashfox`,
        `${base}/index.ts`,
      ]) {
        if (!consumers.has(candidate)) consumers.set(candidate, new Set());
        consumers.get(candidate).add(rel);
      }
    }
  }
  return consumers;
};

const compareFindings = (a, b) =>
  a.path.localeCompare(b.path) ||
  a.line - b.line ||
  a.symbol.localeCompare(b.symbol) ||
  a.category.localeCompare(b.category) ||
  a.expression.localeCompare(b.expression);

export const auditArtDirection = (root = DEFAULT_ROOT) => {
  const absRoot = path.resolve(root);
  const allFiles = listRepoFiles(absRoot);
  const fileTexts = new Map();
  for (const rel of allFiles) {
    fileTexts.set(rel, fs.readFileSync(path.join(absRoot, rel), 'utf8'));
  }

  const scannedFiles = [];
  const shaderFiles = [];
  const uncoveredPaths = [];
  const coverageByDomain = {};
  const findings = [];

  for (const rel of allFiles) {
    const domain = classifyDomain(rel);
    if (!domain) {
      if (isUncoveredRenderPath(rel)) uncoveredPaths.push(rel);
      continue;
    }
    scannedFiles.push(rel);
    coverageByDomain[domain] = (coverageByDomain[domain] ?? 0) + 1;
    const text = fileTexts.get(rel);
    if (/\.(glsl|wgsl|gdshader|shader|hlsl|cginc)$/.test(rel)) shaderFiles.push(rel);
    findings.push(...scanSourceLines(rel, domain, text));
    if (domain === 'generated_shader') {
      findings.push(...scanGeneratedShaderBlocks(absRoot, rel, text));
    }
  }

  const shaderIndex = buildShaderIndex(fileTexts, shaderFiles);
  uncoveredPaths.push(...shaderIndex.missedCoverage);
  findings.push(...scanDeadBindings(shaderIndex, fileTexts, shaderFiles));
  findings.push(...scanUnconsumedWire(fileTexts, allFiles));

  const consumerIndex = buildConsumerIndex(fileTexts, allFiles);
  for (const f of findings) {
    const set = consumerIndex.get(f.path);
    if (set && f.consumers.length === 0) {
      f.consumers = [...set].sort().slice(0, 8);
    }
  }
  findings.sort(compareFindings);

  const byOwner = {};
  const byWorkstream = {};
  const byProvenance = {};
  const byCategory = {};
  const unresolvedSet = new Set();

  for (const f of findings) {
    byOwner[f.owner] = (byOwner[f.owner] ?? 0) + 1;
    byWorkstream[f.workstream] = (byWorkstream[f.workstream] ?? 0) + 1;
    byProvenance[f.provenance] = (byProvenance[f.provenance] ?? 0) + 1;
    byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
    if (f.owner === 'unresolved') unresolvedSet.add(f.path);
  }

  const sortCounts = (obj) =>
    Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));

  const unexplainedCount = findings.filter((f) => f.disposition !== 'keep_standard').length;
  const generatedMismatchCount = findings.filter((f) => f.disposition === 'fix_drift').length;
  const deadBindingCount = findings.filter((f) => f.provenance === 'dead_binding').length;
  const unconsumedWireCount = findings.filter((f) => f.provenance === 'unconsumed_wire').length;
  const verifyReachabilityCount = findings.filter(
    (f) => f.disposition === 'verify_reachability',
  ).length;
  const standardCount = findings.filter((f) => f.provenance === 'math_standard').length;
  const nonLookCount = findings.filter((f) => f.provenance === 'non_look_homonym').length;

  return {
    version: 2,
    scannedFileCount: scannedFiles.length,
    coverageByDomain: sortCounts(coverageByDomain),
    summary: {
      totalFindings: findings.length,
      unexplainedCount,
      generatedMismatchCount,
      deadBindingCount,
      unconsumedWireCount,
      verifyReachabilityCount,
      standardCount,
      nonLookCount,
      byOwner: sortCounts(byOwner),
      byWorkstream: sortCounts(byWorkstream),
      byProvenance: sortCounts(byProvenance),
      byCategory: sortCounts(byCategory),
    },
    unresolvedPaths: [...unresolvedSet].sort(),
    uncoveredPaths: uncoveredPaths.sort(),
    findings,
  };
};

export const formatMarkdownReport = (report) => {
  const lines = [
    '# Art-Direction Audit Summary',
    '',
    `- Scanned files: ${report.scannedFileCount}`,
    `- Total findings: ${report.summary.totalFindings}`,
    `- Unexplained / open findings: ${report.summary.unexplainedCount}`,
    `- Generated shader mismatches: ${report.summary.generatedMismatchCount}`,
    `- Dead shader bindings: ${report.summary.deadBindingCount}`,
    `- Unconsumed wire fields: ${report.summary.unconsumedWireCount}`,
    `- Verify reachability: ${report.summary.verifyReachabilityCount}`,
    `- Standard math/transfer constants (control): ${report.summary.standardCount}`,
    `- Non-look homonyms (data rule, keep_standard): ${report.summary.nonLookCount}`,
    `- Unresolved owner paths: ${report.unresolvedPaths.length}`,
    `- Uncovered render paths: ${report.uncoveredPaths.length}`,
    '',
    '## Coverage by domain',
    '',
    '| Domain | Files |',
    '| --- | ---: |',
    ...Object.entries(report.coverageByDomain).map(([d, c]) => `| ${d} | ${c} |`),
    '',
    '## Findings by workstream',
    '',
    '| Workstream | Count |',
    '| --- | ---: |',
    ...Object.entries(report.summary.byWorkstream).map(([w, c]) => `| ${w} | ${c} |`),
    '',
    '## Findings by owner',
    '',
    '| Owner | Count |',
    '| --- | ---: |',
    ...Object.entries(report.summary.byOwner).map(([o, c]) => `| ${o} | ${c} |`),
  ];
  return `${lines.join('\n')}\n`;
};

const parseCliArgs = (argv) => {
  const opts = {
    root: DEFAULT_ROOT,
    format: 'json',
    failOnUnexplained: false,
    stats: false,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') opts.root = path.resolve(argv[++i]);
    else if (arg === '--format') opts.format = argv[++i];
    else if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--fail-on-unexplained') opts.failOnUnexplained = true;
    else if (arg === '--stats') opts.stats = true;
    else throw new Error(`Unknown flag: ${arg}`);
  }
  return opts;
};

const hasStrictFailure = (report) =>
  report.summary.unexplainedCount > 0 ||
  report.summary.generatedMismatchCount > 0 ||
  report.summary.deadBindingCount > 0 ||
  report.summary.unconsumedWireCount > 0 ||
  report.unresolvedPaths.length > 0 ||
  report.uncoveredPaths.length > 0;

const main = () => {
  const opts = parseCliArgs(process.argv.slice(2));
  const startNs = process.hrtime.bigint();
  const report = auditArtDirection(opts.root);
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  const output =
    opts.format === 'markdown'
      ? formatMarkdownReport(report)
      : `${JSON.stringify(report, null, 2)}\n`;
  if (opts.out) fs.writeFileSync(opts.out, output);
  else process.stdout.write(output);
  if (opts.stats) {
    const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
    process.stderr.write(
      `audit stats: ${elapsedMs.toFixed(1)} ms, ${report.scannedFileCount} files, ${report.summary.totalFindings} findings, rss ${rssMb} MiB\n`,
    );
  }
  if (opts.failOnUnexplained && hasStrictFailure(report)) {
    process.exitCode = 1;
  }
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();
