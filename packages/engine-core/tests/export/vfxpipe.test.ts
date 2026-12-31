import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { MeshoptEncoder } from 'meshoptimizer';
import {
  auditVfx,
  compileVfxRecipe,
  emitVfxGlb,
  encodeCanonicalPng,
  rasterizeCanonicalTexture,
} from '../../src';
import * as mo from '../../src/export/targets/gltf/mesh/meshopt';
import { exportProducts } from '../../src/export/directoryCore';
import { compileNonWorldDirectory } from '../../src/exports/nonWorld';
import { compileDirectoryWorkspace } from '../../src/exports/workspace';
import { GrowableFloat32, GrowableFloat64, GrowableUint32 } from '../../src/math/typedBuffer';
import { collectEntryClosure } from '../../src/project/directory/closure';
import { inspectNativeSource } from '../../src/project/directory/source';
import { makeDirectoryConfig } from '../project/harness';
import { assertValidGlb, parseGlb } from '../support/glb';
import { registerTest } from '../support/pending';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';
import { loadStdLibsCached } from '../support/stdlibs';
import { assertGlbWindingMatchesNormals, assertWindingMatchesNormals } from '../support/winding';

// 1. Soft-alpha raster + PNG roundtrip.
const softRaster = rasterizeCanonicalTexture(8, 8, {
  background: '#ffffff',
  backgroundAlpha: 64,
  alphaMode: 'soft',
  canvasDetails: [{ id: 'core', color: '#ff8a24', alpha: 180, x: 2, y: 2, width: 4, height: 4 }],
  alphaMasks: [],
});
assert.equal(softRaster.rgba.at(3), 64);
assert.equal(softRaster.rgba.at((2 * 8 + 2) * 4 + 3), 180);
assert.equal(encodeCanonicalPng(softRaster)[0], 0x89);

// Mesh storage keeps its native precision; a view aliases it until growth, a copy never does.
for (const [Buffer, stored] of [
  [GrowableFloat32, [Math.fround(0.1), -1, 0.5, 2 ** 32]],
  [GrowableFloat64, [0.1, -1, 0.5, 2 ** 32]],
  [GrowableUint32, [0, 2 ** 32 - 1, 0, 0]],
] as const) {
  const buffer = new Buffer(0);
  buffer.push(0.1);
  const retained = buffer.subarray();
  buffer.push3(-1, 0.5, 2 ** 32);
  const view = buffer.subarray();
  assert.deepEqual(buffer.toArray(), stored);
  buffer.toArray().fill(9);
  view[0] = 7;
  assert.deepEqual([buffer.at(0), view[1], retained[0]], [7, stored[1], stored[0]]);
  buffer.truncate(2);
  buffer.truncate(3);
  assert.deepEqual(buffer.toArray(), [7, stored[1]]);
  buffer.clear();
  assert.equal(buffer.subarray().length, 0);
}
const quads = new GrowableUint32();
quads.pushQuadIndices(4, false);
quads.pushQuadIndices(4, true);
quads.pushOffset([0, 2], 8);
assert.deepEqual(quads.toArray(), [4, 5, 6, 4, 6, 7, 5, 6, 7, 5, 7, 4, 8, 10]);

// 2. VFX DSL import boundary + directory compile -> GLB + Bedrock warning.
const config = makeDirectoryConfig({
  name: 'vfx_pipe',
  packageName: 'vfx_pipe',
  entries: [{ name: 'spark_probe', path: 'vfx/spark_probe.ashfox' }],
  modules: [{ subpath: './palettes', path: 'module/palettes.ashfox' }],
  extra: {
    exports: [
      {
        name: 'spark_probe',
        entry: { packageName: 'vfx_pipe', entryName: 'spark_probe' },
        format: 'glb',
        directory: 'dist/vfx',
      },
    ],
  },
});

const palSource = `ashfox 1
module palettes {
  export resource EmberSolar : palette {
    core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824;
  }
}
`;

const vfxSource = `ashfox 1
vfx spark_probe {
  import "../module/palettes.ashfox" as pal;
  duration = 0.65s; fps = 30; loop = once; palette = pal.EmberSolar;
  element main_slash : slash_arc {
    time = 0.10s..0.34s; blend = additive; emissive = 4; radius = 7u..18u; arc = -75deg..95deg;
    pitch = 14deg; at = (0u, 2u, 0u); rotate = (15deg, 0deg, 0deg); spin = 90deg;
    texture slash_streak { posterize = 4; bristles = 60%; }
    dissolve directional_wipe { edge_glow = core; }
    scale = 0.85 -> 1.10 ease_out -> 1.18;
  }
  emitter sparks : voxel_burst {
    time = 0.13s..0.62s; emissive_over_life = 0.5 -> 2; seed = 42; count = 24; shape = cone(55deg, 3u);
    particle = shard; speed = 18u..34u; life = 0.25s..0.55s;
    gravity = -28u; drag = 1.4; turbulence = curl(1.8, 7u);
    ground { at = 0u; bounce = 45%; friction = 70%; }
    size_over_life = 1.2u -> 0.9u -> 0u; color_over_life = core -> mid -> edge;
  }
}
`;

const entryPath = 'assets/vfx/spark_probe.ashfox';
const local = 'assets/module/palettes.ashfox';
for (const [specifier, ok] of [
  ['../module/palettes.ashfox', true],
  ['./missing.ashfox', false],
  ['../../../assets/module/palettes.ashfox', false],
] as const) {
  const source = vfxSource.replace('../module/palettes.ashfox', specifier);
  const files = new Map([
    [entryPath, { path: entryPath, source }],
    [local, { path: local, source: palSource }],
  ]);
  const std = [...loadStdLibsCached()].map(([spec, text]) => [`library/${spec}.ashfox`, text]);
  const sources = [...[...files.values()].map((f) => [f.path, f.source]), ...std];
  const meta = new Map(sources.map(([p, text]) => [p!, inspectNativeSource(text!, p!)]));
  const closure = collectEntryClosure(entryPath, JSON.parse(config).packages, meta);
  assert.equal(closure.ok, ok, specifier);
  if (!ok)
    assert.equal(
      compileNonWorldDirectory(config, [...files.values()], loadStdLibsCached()).ok,
      false,
    );
}

const inputs = [
  { path: local, source: palSource },
  { path: entryPath, source: vfxSource },
];
for (const [path, recipe, shape] of [
  ['melee/slash', 'MeleeSlash', 'slash_arc'],
  ['impact/shockwave', 'ShockwaveRing', 'ring'],
  ['weapon/arrow_streak', 'ArrowImpact', 'ribbon'],
  ['element/fire', 'FlameBurst', 'dome'],
  ['element/lightning', 'LightningBolt', 'beam'],
  ['element/ice', 'IceShard', 'slash_arc'],
  ['element/arcane', 'ArcanePulse', 'ring'],
  ['element/holy', 'HolyPulse', 'slash_arc'],
  ['impact/burst', 'ImpactBurst', 'ring'],
]) {
  const source = `ashfox 1 vfx spark_probe { import "../module/palettes.ashfox" as pal;
    import "std/vfx/${path}" as hit; use hit.${recipe}; }`;
  const result = compileDirectoryWorkspace(
    config,
    [inputs[0]!, { path: entryPath, source }],
    loadStdLibsCached(),
  );
  assert.ok(result.ok && result.products[0]?.kind === 'vfx', recipe);
  const { elements, particleBursts } = result.products[0].vfx;
  assert.deepEqual(
    elements.map((e) => e.mesh.kind),
    ['flash', shape],
  );
  assert.ok(elements[0]!.endTime < elements[1]!.endTime);
  assert.equal(result.products[0].spec.markStartSeconds, elements[0]!.endTime);
  assert.deepEqual(
    particleBursts.map((b) => b.particleShape),
    ['voxel_cube', 'voxel_cube'],
  );
}
const compiled = compileDirectoryWorkspace(config, inputs, loadStdLibsCached());
assert.deepEqual(compileNonWorldDirectory(config, inputs, loadStdLibsCached()), compiled);
assert.ok(compiled.ok && compiled.products[0]?.kind === 'vfx');
const product = compiled.products[0];
assert.equal(product.spec.markStartSeconds, 0);
assert.equal(auditVfx(product.vfx).passed, true);
assertWindingMatchesNormals(product.vfx.elements[0]!.mesh, 'vfx element mesh');
assert.equal(
  assertGlbWindingMatchesNormals(product.glb, 'vfx product'),
  product.vfx.stats.drawCalls,
);
assert.ok(compiled.warnings?.some((w) => w.code === 'vfx.bedrock.unsupported'));
const { doc: gltf, bin } = parseGlb(product.glb);
assert.equal(product.look.preset, 'moonlit_lantern');
assert.partialDeepStrictEqual(gltf, { extras: { ashfox: { look: product.look } } });
const custom = new Map(loadStdLibsCached());
const provider = 'std/core/look/presets';
custom.set(provider, custom.get(provider)!.replace('"moonlit_lantern"', '"golden_hour"'));
const warm = compileDirectoryWorkspace(config, inputs, custom);
assert.ok(warm.ok && warm.products[0]?.kind === 'vfx');
assert.partialDeepStrictEqual(parseGlb(warm.products[0].glb).doc, {
  extras: { ashfox: { look: { preset: 'golden_hour' } } },
});
assert.deepEqual(
  gltf.materials!.map((m) => {
    const keys = m.extras!.ashfoxEffect!.pixels;
    const first = 4 * (2 + keys[2]!);
    return keys.slice(first, first + 4 * keys[7]!).filter((_, i) => i % 4 === 1);
  }),
  [[4], [0.5, 2]],
);
for (const emissive of [-1, Infinity, NaN]) {
  const elements = [{ ...product.recipe.elements[0]!, emissive }];
  assert.throws(() => compileVfxRecipe({ ...product.recipe, elements }), /emissive/);
}
const sprite = product.vfx.particleBursts[0]!.atlas.rgba.byteLength;
const delivered = gltf.images!.map(({ bufferView }) => {
  const offset = gltf.bufferViews[bufferView!]!.byteOffset ?? 0;
  return bin.getUint32(offset + 16) * bin.getUint32(offset + 20) * 4;
});
assert.deepEqual(delivered, [product.vfx.elements[0]!.texture.rgba.byteLength, sprite]);
assert.equal(product.vfx.stats.textureBytes, delivered[0]! + sprite);

const body = `{ time = 0s..0.5s; scale = 1; alpha = 1 -> 0; texture solid { size = (256, 256); } }`;
const pair = `element wave : ring ${body.replace('{', '{ radius = 8u..16u; refraction = 4;')} element shell : dome ${body}`;
const boundary =
  vfxSource.slice(0, vfxSource.indexOf('element')) +
  `resource solid : texture { color = core; alpha = 1; } ${pair}`;
const burst = vfxSource.slice(vfxSource.indexOf('emitter'));
const probe = (source: string) =>
  compileDirectoryWorkspace(config, [inputs[0]!, { path: entryPath, source }], loadStdLibsCached());
assert.ok(!probe(vfxSource.replace('0.25s..0.55s', '0.55s..0.25s')).ok);
assert.ok(!probe(vfxSource.replace('0.5 -> 2', '1 -> -1')).ok);
for (const size of [64, 128]) {
  const result = probe(
    vfxSource.replace('particle = shard;', `particle = puff; frame_size = ${size};`),
  );
  assert.ok(result.ok && result.products[0]?.kind === 'vfx');
  const { glb, vfx } = result.products[0];
  const { doc, bin } = parseGlb(glb);
  const offset = doc.bufferViews[doc.images![1]!.bufferView!]!.byteOffset ?? 0;
  const side = 2 * (size + 2);
  assert.deepEqual([bin.getUint32(offset + 16), bin.getUint32(offset + 20)], [side, side]);
  assert.equal(vfx.stats.textureBytes, delivered[0]! + 4 * side ** 2);
  const indices = doc.meshes![1]!.primitives[0]!.indices!;
  const faces = doc.accessors![indices]!.count / 3;
  const drawn = vfx.stats.triangles - vfx.elements[0]!.mesh.triangleCount;
  assert.equal(drawn, faces * vfx.stats.particleCount);
}
for (const trigger of ['collision', 'death']) {
  const source = vfxSource
    .replace('shard;', `voxel_cube; secondary = ${trigger}(2);`)
    .replace('0.13s..0.62s', '0s..0s')
    .replace('18u..34u', '1u..2u')
    .replace('0.25s..0.55s', '0.3s..0.3s')
    .replace('curl(1.8, 7u)', 'curl(1.8, 0u)');
  const result = probe(source);
  assert.ok(result.ok && result.products[0]?.kind === 'vfx');
  const { glb, vfx } = result.products[0];
  const tracks = vfx.particleBursts[0]!.tracks;
  assert.equal(tracks.length, 72);
  assert.ok(
    tracks
      .slice(24)
      .every((t) =>
        trigger === 'death' ? t.birthTime === 0.3 : t.birthTime > 0 && t.birthTime < 0.3,
      ),
  );
  assert.deepEqual(emitVfxGlb(vfx, result.products[0].look), glb);
  assert.ok(!probe(source.replace('(2);', '(200);')).ok);
}
for (const shape of ['chip', 'voxel_cube']) {
  const half = vfxSource
    .replace('element main', 'resource half : texture { color = core; alpha = 0.5; } element main')
    .replace('shard;', `${shape}; texture half {}`);
  const [implicit, additive, blend] = ['', 'additive', 'blend'].map((mode) => {
    const row = probe(mode ? half.replace('texture half', `blend = ${mode}; texture half`) : half);
    assert.ok(row.ok && row.products[0]?.kind === 'vfx');
    const { glb, spec, vfx } = row.products[0];
    assert.equal(spec.bursts[0]!.blendMode, mode || 'additive');
    assert.equal(parseGlb(glb).doc.materials!.at(-1)!.extras!.ashfoxBlendMode, mode || 'additive');
    return vfx.particleBursts[0]!.atlas.rgba;
  });
  assert.equal(additive![3], 155);
  assert.equal(blend![3], 128);
  assert.deepEqual(implicit, additive);
}
const chips = probe(
  vfxSource.replace('shard;', 'chip; spin_speed = 530deg; texture timber_grain {}'),
);
assert.ok(chips.ok && chips.products[0]?.kind === 'vfx');
const chip = chips.products[0].vfx;
const layer = chip.particleBursts[0]!;
const firstTrack = layer.tracks[0]!;
const rotation = {
  interpolation: 'LINEAR' as const,
  times: [0, chip.durationSeconds],
  values: [
    [1, 2, 3, 4],
    [-1, -2, -3, -4],
  ] as const,
};
const tracks = [{ ...firstTrack, rotation }, ...layer.tracks.slice(1)];
const roundtrip = emitVfxGlb({ ...chip, particleBursts: [{ ...layer, tracks }] });
assert.equal(assertGlbWindingMatchesNormals(roundtrip, 'chip'), chip.stats.drawCalls);
const packet = parseGlb(roundtrip).doc.materials![1]!.extras!.ashfoxEffect!.pixels;
const q = packet[4 * (2 + packet[2]! + packet[7]!) + 2]! * 4;
assert.deepEqual(packet.slice(q, q + 4), packet.slice(q + 8, q + 12));
assert.ok(Math.abs(Math.hypot(...packet.slice(q, q + 4)) - 1) < 1e-6);
const flash = (seed: number) => {
  const result = probe(
    vfxSource
      .replace('slash_arc', 'flash')
      .replace(/radius = 7u[^}]+texture/, 'radius = 7u; texture')
      .replace('edge_glow = core;', `edge_glow = core; seed = ${seed};`),
  );
  assert.ok(result.ok && result.products[0]?.kind === 'vfx');
  return result.products[0];
};
const core = flash(11);
assert.equal(core.vfx.elements[0]!.mesh.triangleCount, 2);
assert.deepEqual(core.glb, flash(11).glb);
const varied = flash(12);
assert.notDeepEqual(core.glb, varied.glb);
assert.deepEqual(core.vfx.elements[0]!.texture.rgba, varied.vfx.elements[0]!.texture.rgba);
const exact = probe(boundary + '}');
assert.ok(exact.ok && exact.products[0]?.kind === 'vfx');
assert.partialDeepStrictEqual(
  parseGlb(exact.products[0].glb).doc.materials![0]!.extras!.ashfoxEffect,
  { wave: [1, 4] },
);
assert.ok(!probe(boundary.replace('refraction = 4;', 'refraction = 9;') + '}').ok);
const recipe = exact.products[0].recipe;
const limit = exact.products[0].vfx.stats.textureBytes;
assert.equal(compileVfxRecipe(recipe).stats.textureBytes, limit);
for (const count of [1, 24]) {
  const emitters = [{ ...product.recipe.emitters[0]!, count }];
  const reason = `textureBytes ${limit + sprite} exceeds max ${limit}`;
  assert.throws(() => compileVfxRecipe({ ...recipe, emitters }), new RegExp(reason));
  const source = boundary + burst.replace('count = 24', `count = ${count}`);
  const over = probe(
    count === 1 ? source : source.replace('alpha = 1;', 'alpha = pow(u - 2, 0.5);'),
  );
  assert.ok(!over.ok && over.diagnostics[0]?.code === 'vfx.audit');
  assert.equal(over.diagnostics[0].actual, reason);
}
// Adding the fitting clip to the full pair exposes its planned bytes in the rejection.
const mixedBytes = limit + product.vfx.stats.textureBytes;
const elements = [...recipe.elements, ...product.recipe.elements];
assert.throws(
  () => compileVfxRecipe({ ...product.recipe, elements }),
  new RegExp(`textureBytes ${mixedBytes} exceeds`),
);
assert.ok(gltf.extensionsUsed?.includes('KHR_materials_unlit'));
assert.equal(gltf.materials![0]!.extras?.ashfoxBlendMode, 'additive');

// World entry fails closed on compileNonWorldDirectory and exportProducts catches errors.
const mixed = JSON.parse(config);
mixed.packages[0].manifest.entries.push({ name: 'island', path: 'worlds/island.ashfox' });
mixed.packages[0].manifest.modules.push({ subpath: './land', path: 'worlds/land.ashfox' });
const worldFiles = [
  ...inputs,
  {
    path: 'assets/worlds/land.ashfox',
    source: `ashfox 1 module land { import "std/world/surface/terrain" as ground;
export terrain flat { base = 4m; relief = 0m; sea = 0m; top = ground.GrassTopSurface; } }`,
  },
  {
    path: 'assets/worlds/island.ashfox',
    source: `ashfox 1 world island { import "./land.ashfox" as land; seed = 2; block = 1m;
terrain ground { preset = land.flat; size = (64m, 64m); }
preview gate { at = (20m, 20m, 20m); target = (0m, 8m, 0m); } }`,
  },
];
const rejected = compileNonWorldDirectory(JSON.stringify(mixed), worldFiles, loadStdLibsCached());
assert.ok(
  !rejected.ok &&
    /World entries require the world build entry/.test(rejected.diagnostics[0]!.message),
);
const full = compileDirectoryWorkspace(JSON.stringify(mixed), worldFiles, loadStdLibsCached());
assert.ok(full.ok);
const failed = exportProducts(full, () => {
  throw new Error('World export failure');
});
assert.ok(!failed.ok && failed.diagnostics[0]?.code === 'workspace.compile');

// 3. Showcase VFX GLBs validate cleanly with byte determinism.
registerTest(
  (async () => {
    const showcaseVfx = compileShowcaseVfxRecipesCached();
    const eddy = compileVfxRecipe(showcaseVfx.sand_eddy);
    assert.deepEqual(emitVfxGlb(eddy), emitVfxGlb(eddy));
    for (const [name, recipe] of Object.entries(showcaseVfx)) {
      await assertValidGlb(emitVfxGlb(compileVfxRecipe(recipe)), name, { allowWarnings: false });
    }
    const cmd = `require('./scripts/tests/tsRegister').register();require('./packages/engine-core/src/export/targets/gltf/mesh/meshopt').compressGltfWithMeshoptSync({binary:new Uint8Array(64),document:{"asset":{"version":"2.0","generator":"t"},"scene":0,"scenes":[{"nodes":[]}],"nodes":[],"buffers":[{"byteLength":64}],"bufferViews":[{"buffer":0,"byteLength":64,"target":34962}],"accessors":[{"bufferView":0,"count":16,"componentType":5126,"type":"SCALAR"}]}})`;
    const cold = spawnSync(process.execPath, ['-e', cmd], { encoding: 'utf8' });
    assert.ok(cold.status !== 0 && /Meshopt encoder is not ready/.test(cold.stderr));
    const orig = MeshoptEncoder.ready;
    try {
      (MeshoptEncoder.ready = Promise.reject(new Error('init boom'))).catch(() => 0);
      await assert.rejects(() => mo.waitForMeshoptEncoder(), /init boom/);
    } finally {
      await ((MeshoptEncoder.ready = orig), mo.waitForMeshoptEncoder());
    }
  })(),
);
console.log('vfx end-to-end pipeline and glb validation ok');
