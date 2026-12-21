#!/usr/bin/env node
/**
 * Deterministic art-direction look adjustment audit (epic #3502, issue #3503).
 *
 * Scans tracked DSL recipes, std modules, compiler, texture/PBR bakers, glTF
 * exporters, asset-build game/preview paths, manifest defaults, shader-core
 * sources, generated engine shaders, Three.js SDK, Render Core and Bevy Rust
 * SDK files. Resolves local constant aliases and folded arithmetic products,
 * separates sourced mathematical/transfer constants from artistic choices,
 * checks generated shader-core blocks for byte/semantic drift, and emits a
 * deterministic inventory keyed by path, line, symbol, category and owner.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitShaderCore } from '../../packages/library/sdk/shader-core/emit.ts';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const TEXT_EXTS = new Set([
  '.ashfox',
  '.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.glsl',
  '.gdshader',
  '.shader',
  '.hlsl',
  '.cginc',
  '.rs',
  '.json',
]);

const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', 'dist', 'target', 'build']);

const DOMAIN_RULES = [
  ['shader_core', /^packages\/library\/sdk\/shader-core\/.+\.glsl$/],
  [
    'generated_shader',
    /^packages\/library\/sdk\/(three|godot|unity)\/.+\.(glsl|gdshader|shader|hlsl|cginc)$/,
  ],
  ['bevy_sdk', /^packages\/library\/sdk\/bevy\/.+\.rs$/],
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
];

const ENGINE_DIALECTS = {
  three: 'glsl',
  godot: 'gdshader',
  unity: 'hlsl',
};

const OWNER_RULES = [
  // Owner D (#3506): source palettes, surface recipes, procedural/PBR bakers, material atlas tiles.
  [
    'D',
    [
      /^packages\/library\/std\/(world|structure)\/surface\//,
      /^packages\/library\/sdk\/spec\/surface\.ts$/,
      /^packages\/engine-core\/src\/textures\/(surface|textureRecipe)\//,
      /^packages\/engine-core\/src\/textures\/(colorSpace|oklch|paletteRamp|normalMap|curvature|vertexColor|color)\.ts$/,
      /^packages\/engine-core\/src\/compiler\/program\/asset\/texturePbr\.ts$/,
      /^packages\/engine-core\/src\/compiler\/sprite\/rasterMaterial\.ts$/,
      /^packages\/engine-core\/src\/compiler\/structure\/mesh\/atlas(Tiles|Sheet)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/worldAtlas(Custom|Spec)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/material\/(material|textureCompile)\.ts$/,
      /^packages\/library\/std\/.+\.ashfox$/,
      /^docs\/showcase\/.+\.ashfox$/,
    ],
  ],
  // Owner E (#3507): mip chains, atlas packing, game manifest wire and Three/Bevy asset loaders.
  [
    'E',
    [
      /^packages\/library\/sdk\/spec\/(gameManifest|gameNested|worldManifest|worldWire|atlasMips)\.ts$/,
      /^packages\/engine-core\/src\/sdk\/gameManifest\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/material\/(atlasPack|megaAtlas|textures)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/structure\/structureAtlas\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/pcg\//,
      /^packages\/asset-build\/src\/packs\/(game|runtimeProjector)/,
      /^packages\/asset-build\/src\/bundle\/delivery\/worldArtifacts\.ts$/,
      /^packages\/library\/sdk\/three\/adapters\/v185\/(previewAtlas|materialHookAdapter)\.ts$/,
      /^packages\/library\/sdk\/three\/core\/(assets|worldWaterPom|runtime|types|glbPrepare)\.ts$/,
      /^packages\/render-core\/src\/(glbLoad|diorama)\.ts$/,
      /^packages\/library\/sdk\/bevy\/foundation\//,
      /^packages\/library\/sdk\/bevy\/src\/materials\.rs$/,
      /^scripts\/landing\/build\/(previewAtlas|atlasTool)\.js$/,
    ],
  ],
  // Owner F (#3508): look presets, atmosphere, clear near air, scattering, bounce, post and parity.
  [
    'F',
    [
      /^packages\/library\/std\/core\/look\/presets\.ashfox$/,
      /^packages\/library\/sdk\/spec\/(look|lookWire|lookAtmosphere|atmo|timeStages|post|wetness|water|waterWire|ambient|ambience)\.ts$/,
      /^packages\/library\/sdk\/spec\/voxelGi\//,
      /^packages\/library\/sdk\/shader-core\//,
      /^packages\/library\/sdk\/(three|godot|unity)\/.+\.(glsl|gdshader|shader|hlsl|cginc)$/,
      /^packages\/library\/sdk\/three\/core\/(worldAtmo|worldAtmoMath|worldAtmoMaterials|worldLights|post|postGbuffer|worldWaterMount|cloudVolume|world|lampHaze|depthSurface|sunVisibility|voxelGi)/,
      /^packages\/library\/sdk\/three\/core\/post\//,
      /^packages\/render-core\/src\/(lookPost|viewportEnvironment|worldRender)\.ts$/,
      /^packages\/library\/sdk\/bevy\/look\//,
      /^packages\/engine-core\/src\/compiler\/structure\/interior\/mesh\.ts$/,
      /^packages\/engine-core\/src\/compiler\/world\/(atmoLook|worldState)\.ts$/,
      /^packages\/engine-core\/src\/export\/targets\/gltf\/world\/(worldScatter|worldLightBake|worldTerrainAo|worldCanopy|worldSubVoxel|worldWindowLod)\.ts$/,
    ],
  ],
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

// Data-driven open-PR collision records to keep removal ownership acyclic.
const BLOCKING_PR_RULES = [
  {
    pattern: /^packages\/engine-core\/src\/compiler\/structure\/interior\/mesh\.ts$/,
    pr: '#3501',
    issue: '#3492',
  },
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

const toPosix = (p) => p.split(path.sep).join('/');

const classifyDomain = (rel) => {
  for (const [domain, re] of DOMAIN_RULES) {
    if (re.test(rel)) return domain;
  }
  return null;
};

const classifyOwner = (rel) => {
  for (const [owner, patterns] of OWNER_RULES) {
    if (patterns.some((re) => re.test(rel))) return owner;
  }
  return 'unresolved';
};

const matchBlockingPr = (rel) => BLOCKING_PR_RULES.find((r) => r.pattern.test(rel)) ?? null;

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
    if (m[1] !== undefined) tokens.push({ type: 'num', value: Number(m[1]) });
    else if (m[2] !== undefined) tokens.push({ type: 'id', value: m[2] });
    else tokens.push({ type: 'op', value: m[3] });
    cursor = re.lastIndex;
  }
  return tokens;
};

const foldExpr = (expr, env, visiting = new Set()) => {
  const cleaned = expr
    .trim()
    .replace(/\bMath\.PI\b|\bstd::f64::consts::PI\b|\bPI\b/g, String(Math.PI))
    .replace(/\bf64::from\(([^)]+)\)/g, '($1)')
    .replace(/\bas\s+(f32|f64|u32|i32)\b/g, '');
  const tokens = tokenizeExpr(cleaned);
  if (!tokens || tokens.length === 0) return { value: null, refs: [], hops: 0 };
  let idx = 0;
  const refs = [];
  let maxHops = 0;

  const peek = () => tokens[idx];
  const eat = () => tokens[idx++];

  const parsePrimary = () => {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === 'num') {
      eat();
      return tok.value;
    }
    if (tok.type === 'op' && tok.value === '(') {
      eat();
      const inner = parseAdd();
      if (peek()?.value !== ')') return null;
      eat();
      return inner;
    }
    if (tok.type === 'id') {
      eat();
      const name = tok.value;
      if (visiting.has(name) || !env.has(name)) return null;
      visiting.add(name);
      const binding = env.get(name);
      const sub = foldExpr(binding.expr, env, visiting);
      visiting.delete(name);
      if (sub.value === null) return null;
      refs.push(name, ...sub.refs);
      maxHops = Math.max(maxHops, sub.hops + 1);
      return sub.value;
    }
    return null;
  };

  const parseUnary = () => {
    const tok = peek();
    if (tok?.type === 'op' && (tok.value === '-' || tok.value === '+')) {
      eat();
      const v = parseUnary();
      return v === null ? null : tok.value === '-' ? -v : v;
    }
    return parsePrimary();
  };

  const parseMul = () => {
    let left = parseUnary();
    if (left === null) return null;
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/')) {
      const op = eat().value;
      const right = parseUnary();
      if (right === null || (op === '/' && right === 0)) return null;
      left = op === '*' ? left * right : left / right;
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
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };

  const value = parseAdd();
  if (value === null || idx !== tokens.length || !Number.isFinite(value)) {
    return { value: null, refs: [], hops: 0 };
  }
  return {
    value: Math.round(value * 1e7) / 1e7,
    refs: [...new Set(refs)],
    hops: maxHops,
  };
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

const isGeneratedCommentLine = (trimmed) =>
  trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');

const extractFactorExpr = (line) => {
  const defaultMatch = /\?\?\s*([^;,)\]}]+)/.exec(line);
  if (defaultMatch && DEFAULT_RE.test(line))
    return { expr: defaultMatch[1].trim(), isProduct: false };
  const arrowMatch = /=>\s*([^,;{}]+)/.exec(line);
  if (arrowMatch) return { expr: arrowMatch[1].trim(), isProduct: false };
  const mulMatch = /\*\s*([^;,)\]}]+)/.exec(line);
  if (mulMatch) return { expr: mulMatch[1].trim(), isProduct: true };
  const assignMatch = /(?<![=!<>])=(?![=>])\s*([^;,{]+)/.exec(line);
  if (assignMatch) return { expr: assignMatch[1].trim(), isProduct: false };
  const colonMatch = /:\s*([-+]?\d+(?:\.\d+)?(?:\s*[*/]\s*[-+]?\d+(?:\.\d+)?)*)/.exec(line);
  if (colonMatch) return { expr: colonMatch[1].trim(), isProduct: false };
  return null;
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
  if (homonymLabel) {
    return { provenance: 'non_look_homonym', disposition: 'keep_standard' };
  }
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
  if (folded.hops > 0) {
    return { provenance: 'artistic_alias', disposition: 'remove_or_justify' };
  }
  if (/[*\/]/.test(expr) && folded.value !== null) {
    return { provenance: 'artistic_composed', disposition: 'remove_or_justify' };
  }
  return { provenance: 'artistic_inline', disposition: 'remove_or_justify' };
};

const analyzeNumericSubExprs = (rawLine, expr, env) => {
  const direct = foldExpr(expr, env);
  if (direct.value !== null) return { folded: direct, usedExpr: expr };
  const mulMatches = [
    ...rawLine.matchAll(/\*=\s*([^;]+)|\*\s*\(([^)]+)\)|\*\s*([A-Za-z0-9_.$]+)/g),
  ];
  for (const m of mulMatches) {
    const candidate = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    const folded = foldExpr(candidate, env);
    if (folded.value !== null) return { folded, usedExpr: candidate };
  }
  return { folded: direct, usedExpr: expr };
};

const inspectChainedProduct = (rawLine, env) => {
  const productRe =
    /(?:^|[\s(=+\-,])([A-Za-z0-9_.$]+(?:\s*[*/]\s*\(?[A-Za-z0-9_.$]+(?:\s*[*/]\s*[A-Za-z0-9_.$]+)*\)?)+)/g;
  let best = null;
  for (const m of rawLine.matchAll(productRe)) {
    const seg = m[1].trim();
    const parts = seg.split(/\s*([*/])\s*/);
    const vals = [];
    const ops = [];
    const refs = [];
    let hops = 0;
    for (let i = 0; i < parts.length; i += 2) {
      const tok = parts[i].replace(/[()]/g, '').trim();
      if (!tok) continue;
      const f = foldExpr(tok, env);
      if (f.value !== null) {
        if (vals.length > 0) ops.push(parts[i - 1]);
        vals.push(f.value);
        refs.push(...f.refs);
        hops = Math.max(hops, f.hops);
      }
    }
    if (vals.length < 2) continue;
    let value = vals[0];
    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i];
      const rhs = vals[i + 1];
      if (op === '/' && rhs === 0) {
        value = null;
        break;
      }
      value = op === '*' ? value * rhs : value / rhs;
    }
    if (value === null || !Number.isFinite(value)) continue;
    const exprParts = [String(vals[0])];
    for (let i = 0; i < ops.length; i += 1) exprParts.push(ops[i], String(vals[i + 1]));
    const candidate = {
      usedExpr: refs.length > 0 ? seg : exprParts.join(' '),
      folded: {
        value: Math.round(value * 1e7) / 1e7,
        refs: [...new Set(refs)],
        hops,
      },
    };
    if (!best || refs.length > best.folded.refs.length) best = candidate;
  }
  return best;
};

const scanSourceLines = (rel, domain, text) => {
  const owner = classifyOwner(rel);
  const lines = text.split('\n');
  const env = collectBindings(lines);
  const findings = [];
  let designName = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || isGeneratedCommentLine(trimmed)) continue;
    const codeLine = rawLine.replace(/\/\/.*$/, '');
    const designMatch = /export\s+design\s+([A-Za-z0-9_]+)/.exec(trimmed);
    if (designMatch) designName = designMatch[1];
    if (trimmed === '}') designName = null;

    if (!LOOK_SIGNAL_RE.test(codeLine) && !STAGE_RE.test(codeLine)) continue;
    const catHit = extractCategory(codeLine);
    if (!catHit) continue;
    const [category, meta] = catHit;

    // Skip plain type signatures, imports, and exports without numeric adjustments.
    if (/^\s*(import|export\s+type|type|interface)\b/.test(codeLine)) continue;

    const factor = extractFactorExpr(codeLine);
    if (!factor) continue;

    const chained = inspectChainedProduct(codeLine, env);
    const { folded, usedExpr } = chained ?? analyzeNumericSubExprs(codeLine, factor.expr, env);

    // Report numeric adjustments and explicit stage/default/transfer entries.
    if (folded.value === null && !STAGE_RE.test(codeLine) && !STANDARD_HELPER_RE.test(codeLine)) {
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
    const blockingPr = matchBlockingPr(rel);

    findings.push({
      path: rel,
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
      blockedByPr: blockingPr?.pr,
      blockedByIssue: blockingPr?.issue,
      consumers: [],
      disposition,
      owner: provenance === 'math_standard' || provenance === 'non_look_homonym' ? 'none' : owner,
    });
  }
  return findings;
};

const scanGeneratedShaderBlocks = (root, rel, text) => {
  const mEngine = /^packages\/library\/sdk\/(three|godot|unity)\//.exec(rel);
  if (!mEngine) return [];
  const dialect = ENGINE_DIALECTS[mEngine[1]];
  const lines = text.split('\n');
  const findings = [];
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
      if (!fs.existsSync(coreAbs)) {
        findings.push({
          path: rel,
          line: active.line,
          symbol: `@ashfox:generated:${active.module}`,
          category: 'tone_response',
          domain: 'generated_shader',
          expression: `missing ${coreRel}`,
          foldedValue: null,
          inputUnit: 'glsl_module',
          outputUnit: dialect,
          colorSpace: 'linear',
          provenance: 'generated_shader',
          aliasChain: [coreRel],
          consumers: [rel],
          disposition: 'fix_drift',
          owner: classifyOwner(rel),
        });
      } else {
        const coreSource = fs.readFileSync(coreAbs, 'utf8');
        const expected = emitShaderCore(active.module, coreSource, dialect);
        const actual = active.body
          .map((l) => l.replace(/^\s+/, '').replace(/\s+$/, ''))
          .join('\n')
          .trim();
        const expectedNorm = expected
          .split('\n')
          .map((l) => l.replace(/^\s+/, '').replace(/\s+$/, ''))
          .join('\n')
          .trim();
        if (actual !== expectedNorm) {
          findings.push({
            path: rel,
            line: active.line,
            symbol: `@ashfox:generated:${active.module}`,
            category: active.module === 'aerial' ? 'fog' : 'tone_response',
            domain: 'generated_shader',
            expression: `drifted from ${coreRel} (${dialect})`,
            foldedValue: null,
            inputUnit: 'glsl_module',
            outputUnit: dialect,
            colorSpace: 'linear',
            provenance: 'generated_shader',
            aliasChain: [coreRel],
            consumers: [rel],
            disposition: 'fix_drift',
            owner: classifyOwner(rel),
          });
        }
      }
      active = null;
      continue;
    }
    if (active) active.body.push(lines[i]);
  }
  return findings;
};

const buildConsumerIndex = (root, files) => {
  const consumers = new Map();
  const importRe = /(?:from\s+|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
  for (const rel of files) {
    if (!/\.(ts|js|mjs|ashfox)$/.test(rel)) continue;
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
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
  const scannedFiles = [];
  const coverageByDomain = {};
  const findings = [];

  for (const rel of allFiles) {
    const domain = classifyDomain(rel);
    if (!domain) continue;
    scannedFiles.push(rel);
    coverageByDomain[domain] = (coverageByDomain[domain] ?? 0) + 1;
    const text = fs.readFileSync(path.join(absRoot, rel), 'utf8');
    findings.push(...scanSourceLines(rel, domain, text));
    if (domain === 'generated_shader') {
      findings.push(...scanGeneratedShaderBlocks(absRoot, rel, text));
    }
  }

  const consumerIndex = buildConsumerIndex(absRoot, allFiles);
  for (const f of findings) {
    const set = consumerIndex.get(f.path);
    if (set && f.consumers.length === 0) {
      f.consumers = [...set].sort().slice(0, 8);
    }
  }
  findings.sort(compareFindings);

  const byOwner = { D: 0, E: 0, F: 0, none: 0, unresolved: 0 };
  const byProvenance = {};
  const byCategory = {};
  const unresolvedSet = new Set();

  for (const f of findings) {
    byOwner[f.owner] = (byOwner[f.owner] ?? 0) + 1;
    byProvenance[f.provenance] = (byProvenance[f.provenance] ?? 0) + 1;
    byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
    if (f.owner === 'unresolved') unresolvedSet.add(f.path);
  }

  const unexplainedCount = findings.filter(
    (f) => f.disposition === 'remove_or_justify' || f.disposition === 'fix_drift',
  ).length;
  const generatedMismatchCount = findings.filter((f) => f.disposition === 'fix_drift').length;
  const standardCount = findings.filter((f) => f.provenance === 'math_standard').length;
  const nonLookCount = findings.filter((f) => f.provenance === 'non_look_homonym').length;

  return {
    version: 1,
    scannedFileCount: scannedFiles.length,
    coverageByDomain: Object.fromEntries(
      Object.entries(coverageByDomain).sort(([a], [b]) => a.localeCompare(b)),
    ),
    summary: {
      totalFindings: findings.length,
      unexplainedCount,
      generatedMismatchCount,
      standardCount,
      nonLookCount,
      byOwner,
      byProvenance: Object.fromEntries(
        Object.entries(byProvenance).sort(([a], [b]) => a.localeCompare(b)),
      ),
      byCategory: Object.fromEntries(
        Object.entries(byCategory).sort(([a], [b]) => a.localeCompare(b)),
      ),
    },
    unresolvedPaths: [...unresolvedSet].sort(),
    findings,
  };
};

export const formatMarkdownReport = (report) => {
  const lines = [
    '# Art-Direction Audit Summary',
    '',
    `- Scanned files: ${report.scannedFileCount}`,
    `- Total findings: ${report.summary.totalFindings}`,
    `- Unexplained artistic/default/stage adjustments: ${report.summary.unexplainedCount}`,
    `- Generated shader mismatches: ${report.summary.generatedMismatchCount}`,
    `- Standard math/transfer constants (control): ${report.summary.standardCount}`,
    `- Non-look homonyms (data rule, keep_standard): ${report.summary.nonLookCount}`,
    `- Unresolved owner paths: ${report.unresolvedPaths.length}`,
    '',
    '## Coverage by domain',
    '',
    '| Domain | Files |',
    '| --- | ---: |',
    ...Object.entries(report.coverageByDomain).map(([d, c]) => `| ${d} | ${c} |`),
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
  const opts = { root: DEFAULT_ROOT, format: 'json', failOnUnexplained: false, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') opts.root = path.resolve(argv[++i]);
    else if (arg === '--format') opts.format = argv[++i];
    else if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--fail-on-unexplained') opts.failOnUnexplained = true;
    else throw new Error(`Unknown flag: ${arg}`);
  }
  return opts;
};

const main = () => {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = auditArtDirection(opts.root);
  const output =
    opts.format === 'markdown'
      ? formatMarkdownReport(report)
      : `${JSON.stringify(report, null, 2)}\n`;
  if (opts.out) fs.writeFileSync(opts.out, output);
  else process.stdout.write(output);
  if (opts.failOnUnexplained && report.summary.unexplainedCount > 0) {
    process.exitCode = 1;
  }
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();
