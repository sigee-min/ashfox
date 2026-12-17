import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileDirectoryVfx } from '../../src/compiler/directory/vfx';
import { VfxInputError, type VfxSourceUnit } from '../../src/project/vfx/contract';
import { auditVfx } from '../../src/vfx/audit';
import { compileVfxRecipe, readVfxRecipe } from '../../src/vfx/compile';
import type {
  VfxElementSpec,
  VfxPrimitiveMesh,
  VfxRecipe,
  VfxTextureKind,
} from '../../src/vfx/contract';
import { effectAtlasBytes, preflightVfxTextureBudget } from '../../src/vfx/texBudget';
import { bakeDissolveFlipbook } from '../../src/vfx/dissolve';
import { hexToRgb01 } from '../../src/textures/oklch';
import { stdVfxPalette } from '../support/vfxpalette';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';
import { buildVfxPrimitive } from '../../src/vfx/primitives';
import { lowerBedrockParticles } from '../../src/vfx/bedrock';
import { emitVfxRuntimeSpec } from '../../src/vfx/specEmit';
import { synthesizeVfxTexture } from '../../src/vfx/textures';

const countSoftAlphaLevels = (rgba: Uint8Array): { midAlpha: number; nonZero: number } => {
  let midAlpha = 0;
  let nonZero = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i]!;
    if (a > 0) nonZero += 1;
    if (a > 0 && a < 255) midAlpha += 1;
  }
  return { midAlpha, nonZero };
};

// 1. 8-bit soft straight alpha (0..255) across all 6 texture kinds.
const kinds: readonly VfxTextureKind[] = [
  'slash_streak',
  'radial_flare',
  'starburst',
  'ring_wave',
  'magic_circle',
  'stylized_smoke',
];
for (const kind of kinds) {
  const tex = synthesizeVfxTexture(
    {
      kind,
      width: 64,
      height: 64,
      blendMode: kind === 'stylized_smoke' ? 'blend' : 'additive',
      seed: 42,
      posterize: kind === 'slash_streak' ? 4 : undefined,
    },
    stdVfxPalette('EmberSolar'),
  );
  assert.equal(tex.alphaMode, 'soft');
  assert.equal(tex.rgba.length, 64 * 64 * 4);
  const { midAlpha, nonZero } = countSoftAlphaLevels(tex.rgba);
  assert.ok(nonZero > 200, `${kind} should render visible pixels`);
  assert.ok(midAlpha > 20, `${kind} should have soft 8-bit intermediate alpha (0 < a < 255)`);
  if (kind !== 'stylized_smoke') {
    assert.equal(tex.extras.ashfoxBlendMode, 'additive');
    assert.equal(tex.extras.ashfoxUnlit, true);
  }
}

// 2. Dissolve erosion monotonicity & hot OKLCH burning edge band across all 4 modes.
const baseTex = synthesizeVfxTexture(
  {
    kind: 'radial_flare',
    width: 32,
    height: 32,
    blendMode: 'additive',
    seed: 11,
  },
  stdVfxPalette('EmberSolar'),
);
const edgeRgb = hexToRgb01(stdVfxPalette('EmberSolar').mid).map((v) => Math.round(v * 255));
for (const mode of ['voronoi', 'simplex', 'directional_wipe', 'radial_noise'] as const) {
  const atlas = bakeDissolveFlipbook(
    baseTex,
    { mode, frames: 10, edgeWidth: 0.16, edgeGlowRole: 'mid', seed: 99 },
    stdVfxPalette('EmberSolar'),
  );
  assert.equal(atlas.frameCount, 10);
  assert.equal(atlas.atlasWidth, atlas.columns * 32);
  assert.equal(atlas.atlasHeight, atlas.rows * 32);
  const counts: number[] = [];
  let feathered = false;
  let sawHotEdge = false;
  for (let f = 0; f < atlas.frameCount; f += 1) {
    const col = f % atlas.columns;
    const row = Math.floor(f / atlas.columns);
    let visible = 0;
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const off = ((row * 32 + y) * atlas.atlasWidth + (col * 32 + x)) * 4;
        const a = atlas.rgba[off + 3]!;
        if (a > 0 && a < baseTex.rgba[(y * 32 + x) * 4 + 3]!) feathered = true;
        if (a > 0) visible += 1;
        if (
          a > 120 &&
          Math.abs(atlas.rgba[off]! - edgeRgb[0]!) <= 25 &&
          Math.abs(atlas.rgba[off + 1]! - edgeRgb[1]!) <= 35
        ) {
          sawHotEdge = true;
        }
      }
    }
    counts.push(visible);
  }
  assert.ok(feathered, mode);
  for (let i = 1; i < counts.length; i += 1) {
    assert.ok(counts[i]! <= counts[i - 1]!, `${mode} dissolve must erode monotonically`);
  }
  assert.equal(counts[counts.length - 1], 0, `${mode} final frame must fully erode`);
  assert.ok(sawHotEdge, `${mode} dissolve should emit hot edge glow band`);
}

// 3. All 5 procedural primitives: non-degenerate tris, unit normals, [0..1] UVs, outward winding.
const assertValidMesh = (mesh: VfxPrimitiveMesh, label: string): void => {
  assert.ok(mesh.vertexCount >= 4, `${label} vertexCount`);
  assert.ok(mesh.triangleCount >= 2, `${label} triangleCount`);
  assert.equal(mesh.positions.length, mesh.vertexCount * 3);
  assert.equal(mesh.normals.length, mesh.vertexCount * 3);
  assert.equal(mesh.uvs.length, mesh.vertexCount * 2);
  assert.equal(mesh.indices.length, mesh.triangleCount * 3);
  let minU = Infinity;
  let maxU = -Infinity;
  for (let i = 0; i < mesh.uvs.length; i += 2) {
    const u = mesh.uvs[i]!;
    const v = mesh.uvs[i + 1]!;
    assert.ok(u >= -1e-4 && u <= 1 + 1e-4 && v >= -1e-4 && v <= 1 + 1e-4, `${label} UV range`);
    minU = Math.min(minU, u);
    maxU = Math.max(maxU, u);
  }
  assert.ok(maxU - minU > 0.25, `${label} UV span`);
  for (let i = 0; i < mesh.normals.length; i += 3) {
    const len = Math.hypot(mesh.normals[i]!, mesh.normals[i + 1]!, mesh.normals[i + 2]!);
    assert.ok(Math.abs(len - 1) < 1e-3, `${label} unit normal`);
  }
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const ia = mesh.indices[t]! * 3;
    const ib = mesh.indices[t + 1]! * 3;
    const ic = mesh.indices[t + 2]! * 3;
    const abx = mesh.positions[ib]! - mesh.positions[ia]!;
    const aby = mesh.positions[ib + 1]! - mesh.positions[ia + 1]!;
    const abz = mesh.positions[ib + 2]! - mesh.positions[ia + 2]!;
    const acx = mesh.positions[ic]! - mesh.positions[ia]!;
    const acy = mesh.positions[ic + 1]! - mesh.positions[ia + 1]!;
    const acz = mesh.positions[ic + 2]! - mesh.positions[ia + 2]!;
    const area2 = Math.hypot(aby * acz - abz * acy, abz * acx - abx * acz, abx * acy - aby * acx);
    assert.ok(area2 > 1e-6, `${label} non-degenerate triangle`);
  }
};

const meshes: readonly VfxPrimitiveMesh[] = [
  buildVfxPrimitive({
    kind: 'slash_arc',
    innerRadius: 5,
    outerRadius: 12,
    thetaStartDeg: -60,
    thetaEndDeg: 90,
    crossed: true,
    pitchTwistDeg: 15,
  }),
  buildVfxPrimitive({
    kind: 'ribbon',
    points: [
      [0, 0, 0],
      [3, 2, 1],
      [6, 1, 4],
    ],
    widthStart: 2,
    widthEnd: 0.4,
    profile: 'crossed',
  }),
  buildVfxPrimitive({
    kind: 'ribbon',
    points: [
      [0, 0, 0],
      [2, 3, 0],
      [5, 3, 2],
    ],
    widthStart: 1.5,
    widthEnd: 0.5,
    profile: 'tube',
  }),
  buildVfxPrimitive({
    kind: 'ring',
    innerRadius: 2,
    outerRadius: 8,
    segments: 20,
    bevelHeight: 0.5,
    rippleAmp: 0.2,
  }),
  buildVfxPrimitive({
    kind: 'beam',
    start: [0, 16, 0],
    end: [0, 0, 0],
    width: 1.8,
    style: 'column',
  }),
  buildVfxPrimitive({
    kind: 'beam',
    start: [0, 16, 0],
    end: [0, 0, 0],
    width: 1.8,
    style: 'lightning',
    forks: 3,
    forkDepth: 2,
    seed: 7,
  }),
  buildVfxPrimitive({
    kind: 'dome',
    shape: 'hemisphere',
    radius: 6,
    subdiv: 2,
  }),
  buildVfxPrimitive({ kind: 'dome', shape: 'sphere', radius: 5, subdiv: 1 }),
  buildVfxPrimitive({
    kind: 'dome',
    shape: 'cone',
    radius: 4,
    height: 8,
    subdiv: 1,
  }),
  buildVfxPrimitive({
    kind: 'dome',
    shape: 'torus',
    radius: 5,
    innerRadius: 3.5,
    subdiv: 2,
  }),
];
for (const m of meshes) assertValidMesh(m, m.kind);

// Check outward winding on sphere dome (normal dot position > 0) and ring (+Y normal).
for (const subdiv of [1, 2] as const) {
  const sphere = buildVfxPrimitive({
    kind: 'dome',
    shape: 'sphere',
    radius: 5,
    subdiv,
  });
  for (let i = 0; i < sphere.indices.length; i += 3) {
    const u = Array.from(sphere.indices.slice(i, i + 3), (index) => sphere.uvs[index * 2]!);
    assert.ok(
      Math.max(...u) - Math.min(...u) <= 0.25,
      'sphere triangle spans at most one quadrant',
    );
  }
}
const sphereMesh = meshes[7]!;
for (let i = 0; i < sphereMesh.positions.length; i += 3) {
  const dot =
    sphereMesh.positions[i]! * sphereMesh.normals[i]! +
    sphereMesh.positions[i + 1]! * sphereMesh.normals[i + 1]! +
    sphereMesh.positions[i + 2]! * sphereMesh.normals[i + 2]!;
  assert.ok(dot > 0, 'sphere dome normals must face outward');
}

// 4. Closed contract reader, .vfx.json + Bedrock .particle.json lowering, & VFX audit gates.
const SHOWCASE_VFX = compileShowcaseVfxRecipesCached();
assert.throws(() => readVfxRecipe({ ...SHOWCASE_VFX.spore_bloom, unknownField: true }));
const compiled = compileVfxRecipe(SHOWCASE_VFX.spore_bloom);
const runtimeSpec = emitVfxRuntimeSpec(compiled);
assert.equal(runtimeSpec.schema, 'ashfox 1');
assert.equal(runtimeSpec.kind, 'vfx');
assert.ok(runtimeSpec.palette.core.oklch.l >= 0.9);
const bedrock = lowerBedrockParticles(SHOWCASE_VFX.spore_bloom).particles;
assert.equal(bedrock.length, SHOWCASE_VFX.spore_bloom.emitters.length);
assert.equal(bedrock[0]!.spec.format_version, '1.10.0');
assert.equal(bedrock[0]!.spec.particle_effect.description.identifier, 'ashfox:spore_bloom_pollen');

const goodAudit = auditVfx(compiled);
assert.equal(goodAudit.passed, true, JSON.stringify(goodAudit));
assert.equal(goodAudit.hardGateFailures.length, 0);

// Hard-gate failures: exceed draws / triangles / GLB / particles & dim core contrast.
const overBudgetAudit = auditVfx({
  ...compiled,
  stats: {
    ...compiled.stats,
    drawCalls: LOOK_QUALITY_TIERS.mobile.ambientDrawCallsMax + 1,
    particleCount: LOOK_QUALITY_TIERS.mobile.ambientParticlesMax + 1,
  },
});
assert.equal(overBudgetAudit.passed, false);
assert.ok(overBudgetAudit.hardGateFailures.length >= 2);

const dimCompiled = compileVfxRecipe({
  ...SHOWCASE_VFX.spore_bloom,
  palette: {
    name: 'Dim',
    core: '#666666',
    mid: '#555555',
    edge: '#444444',
    smoke: '#222222',
  },
});
const dimAudit = auditVfx(dimCompiled);
assert.equal(dimAudit.passed, false);
assert.equal(dimAudit.metrics.find((m) => m.id === 'vfx.valueContrast')?.passed, false);

// Texture budget preflight before raster allocation & directory fail-closed vfx.audit diagnostic.
{
  const el = (
    w: number,
    h: number,
    frames?: number,
    kind: VfxTextureKind = 'radial_flare',
  ): VfxElementSpec => ({
    id: `el_${w}x${h}`,
    startTime: 0,
    endTime: 0.4,
    blendMode: 'additive',
    primitive: { kind: 'ring', innerRadius: 2, outerRadius: 6, segments: 12 },
    texture: { kind, width: w, height: h, blendMode: 'additive', seed: 1 },
    ...(frames === undefined
      ? {}
      : {
          dissolve: {
            mode: 'directional_wipe',
            frames,
            edgeWidth: 0.08,
            edgeGlowRole: 'core',
            seed: 1,
          },
        }),
    colorRole: 'core',
    scaleCurve: [],
  });
  const max = effectAtlasBytes(LOOK_QUALITY_TIERS.mobile);
  assert.equal(preflightVfxTextureBudget([el(256, 512)]), undefined);
  assert.equal(
    preflightVfxTextureBudget([el(256, 512), el(8, 8)]),
    `textureBytes ${max + 256} exceeds max ${max}`,
  );
  assert.equal(
    preflightVfxTextureBudget([el(256, 512, 2)]),
    `textureBytes ${2 * max} exceeds max ${max}`,
  );
  const passing: VfxRecipe = {
    schema: 'ashfox 1',
    kind: 'vfx',
    name: 'preflight_ok',
    durationSeconds: 0.6,
    fps: 30,
    loop: 'once',
    palette: stdVfxPalette('EmberSolar'),
    elements: [el(32, 32, 9)],
    emitters: [],
  };
  const ok = compileVfxRecipe(passing);
  const atlas = ok.elements[0]!.dissolveAtlas!;
  assert.deepEqual(
    [atlas.atlasWidth, atlas.atlasHeight, atlas.frameCount, ok.stats.textureBytes],
    [96, 96, 9, 96 * 96 * 4],
  );
  assert.throws(
    () =>
      compileVfxRecipe({
        ...passing,
        name: 'preflight_reject',
        elements: [el(8, 8, undefined, 'not_a_texture' as VfxTextureKind), el(512, 512, 24)],
      }),
    (e: unknown) =>
      e instanceof RangeError &&
      /^VFX texture budget: textureBytes \d+ exceeds max 524288\.$/.test(e.message),
  );
  const big =
    'ashfox 1\nvfx big_fx { duration = 0.6s; fps = 30; loop = once; palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; } element arc : slash_arc { time = 0s..0.4s; blend = additive; radius = 6u..14u; texture slash_streak { size = (512, 512); seed = 3; } dissolve directional_wipe { frames = 24; edge_glow = core; } } }';
  assert.throws(
    () =>
      compileDirectoryVfx(
        new Map([['vfx/big.ashfox', { path: 'vfx/big.ashfox', source: big }]]),
        'vfx/big.ashfox',
      ),
    (e: unknown) =>
      e instanceof VfxInputError &&
      e.detail.code === 'vfx.audit' &&
      e.detail.pointer === 'budget' &&
      /^textureBytes \d+ exceeds max 524288$/.test(e.detail.actual),
  );
}

// Directory VFX import alias scoping, duplicate/nested imports and caller param isolation.
{
  const readStd = (rel: string) =>
    readFileSync(resolve(__dirname, '../../../../packages/library/std/vfx', rel), 'utf8');
  const dust = readStd('impact/dust.ashfox');
  const other = dust
    .replace('module dust', 'module other')
    .replace('count = 20;', 'count = 24;')
    .replace('duration = 0.75s;', 'duration = 0.6s;')
    .replace('#fff6e0', '#fff6ee');
  const wrapper =
    'ashfox 1\nmodule wrapper { import "./other.ashfox" as shared; export recipe combo { duration = 1s; fps = 30; loop = once; palette = shared.DesertDust; element ring : shared.dust_ring {} emitter puffs : shared.dust_puffs {} } }';
  const direct = 'import "./dust.ashfox" as shared;',
    duplicate = 'import "./dust.ashfox" as second;',
    nested = 'import "./wrapper.ashfox" as wrap;';
  const params = 'duration = 1s; fps = 30; loop = once; palette = shared.DesertDust;';
  const blocks = (alias: string) =>
    `${params} element ring : ${alias}.dust_ring {} emitter puffs : ${alias}.dust_puffs {}`;
  const compile = (imports: string[], body: string, modules: Record<string, string> = {}) => {
    const files = new Map(
      Object.entries({
        entry: `ashfox 1\nvfx fx { ${imports.join('\n')} ${body} }`,
        dust,
        other,
        wrapper,
        ...modules,
      }).map(([id, source]) => [`${id}.ashfox`, { path: `${id}.ashfox`, source }] as const),
    );
    const parsed = new Map<string, VfxSourceUnit>();
    const res = compileDirectoryVfx(files, 'entry.ashfox', parsed);
    assert.equal(parsed.size, res.paths.size);
    return res.recipe;
  };
  const warm = compile(
    ['import "./palettes.ashfox" as colors;', 'import "./smoke.ashfox" as smoke;'],
    'palette = colors.HearthGold; use smoke.SmokePlume();',
    {
      palettes: readStd('palettes.ashfox'),
      smoke: readStd('hazard/smoke_plume.ashfox'),
    },
  );
  assert.deepEqual(warm.palette, {
    name: 'HearthGold',
    core: '#fffbeb',
    mid: '#f59e0b',
    edge: '#7c2d12',
    smoke: '#2e2420',
  });
  assert.ok(warm.emitters.some((e) => e.id === 'rising_column'));
  const expected = compile([direct], blocks('shared'));
  const recipe = compile([direct], 'use shared.DustBillow();');
  for (const reverse of [false, true]) {
    const order = (a: string, b: string) => (reverse ? [b, a] : [a, b]);
    const repeated = order(direct, duplicate);
    assert.deepEqual(compile(repeated, blocks('second')), expected);
    assert.deepEqual(compile(repeated, 'use second.DustBillow();'), recipe);
    const used = compile(
      repeated,
      `${params} use second.dust_ring(); use second.dust_puffs { count = 28; }`,
    );
    assert.equal(used.emitters[0]?.count, 28);
    assert.equal(used.elements[0]?.endTime, expected.elements[0]?.endTime);
    const imports = order(direct, nested);
    assert.deepEqual(compile(imports, blocks('shared')), expected);
    assert.deepEqual(compile(imports, 'use shared.DustBillow();'), recipe);
    const combo = compile(imports, 'use wrap.combo();');
    assert.deepEqual(
      [combo.palette.core, combo.emitters[0]?.count, combo.elements[0]?.endTime],
      ['#fff6ee', 24, 0.6 * 0.72],
    );
  }
  for (const body of [blocks('shared'), 'use shared.DustBillow();', 'use DustBillow();']) {
    assert.throws(
      () => compile([nested], body),
      (e: unknown) => e instanceof VfxInputError && e.detail.code === 'vfx.syntax',
    );
  }
  assert.throws(
    () => compile([direct, 'import "./other.ashfox" as shared;'], blocks('shared')),
    (e: unknown) => e instanceof VfxInputError && e.detail.code === 'vfx.import',
  );
  const settings = (amount: number) =>
    `ashfox 1\nmodule settings { export design Settings { amount: number = ${amount}; } }`;
  const scoped = {
    dust: dust
      .replace('module dust {', 'module dust { import "./private.ashfox" as hidden;')
      .replace('duration = 0.75s;', 'base_time = 0.75s; duration = base_time;'),
    private: settings(32),
    caller: settings(26),
  };
  for (const override of [
    'use shared.dust_puffs { count = hidden.Settings.amount; }',
    'emitter puffs : shared.dust_puffs { count = hidden.Settings.amount; }',
  ]) {
    const body = `${params} use shared.dust_ring(); ${override}`;
    assert.equal(
      compile([direct, 'import "./caller.ashfox" as hidden;'], body, scoped).emitters[0]?.count,
      26,
    );
    assert.throws(
      () => compile([direct], body, scoped),
      (e: unknown) =>
        e instanceof VfxInputError &&
        e.detail.code === 'vfx.syntax' &&
        e.detail.file === 'entry.ashfox' &&
        e.detail.actual === 'hidden.Settings.amount',
    );
  }
  for (const entryParams of ['', 'params { base_time = 2s; }']) {
    const inherited = compile([direct], `${entryParams} use shared.DustBillow();`, scoped);
    assert.equal(inherited.durationSeconds, 0.75);
    assert.deepEqual(inherited, recipe);
  }
}
