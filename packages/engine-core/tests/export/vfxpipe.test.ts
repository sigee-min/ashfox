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
import {
  compressGltfWithMeshopt,
  compressGltfWithMeshoptSync,
  waitForMeshoptEncoder,
} from '../../src/export/targets/gltf/mesh/meshopt';
import { compileDirectoryVfx } from '../../src/compiler/directory/vfx';
import { exportProducts } from '../../src/export/directoryCore';
import { compileNonWorldDirectory } from '../../src/exports/nonWorld';
import { compileDirectoryWorkspace } from '../../src/exports/workspace';
import { collectEntryClosure } from '../../src/project/directory/closure';
import { inspectNativeSource } from '../../src/project/directory/source';
import { VfxInputError } from '../../src/project/vfx/contract';
import { makeDirectoryConfig } from '../project/harness';
import { assertValidGlb, parseGlbJson } from '../support/glb';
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
    time = 0.10s..0.34s; blend = additive; radius = 7u..18u; arc = -75deg..95deg;
    pitch = 14deg; at = (0u, 2u, 0u); rotate = (15deg, 0deg, 0deg); spin = 90deg;
    texture slash_streak { posterize = 4; bristles = 60%; }
    dissolve directional_wipe { frames = 10; edge_glow = core; }
    scale = 0.85 -> 1.10 ease_out -> 1.18;
  }
  emitter sparks : voxel_burst {
    time = 0.13s..0.62s; seed = 42; count = 24; shape = cone(55deg, 3u);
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
  const meta = new Map([...files].map(([p, f]) => [p, inspectNativeSource(f.source, p)]));
  const closure = collectEntryClosure(entryPath, JSON.parse(config).packages, meta);
  assert.equal(closure.ok, ok, specifier);
  if (!ok) {
    assert.throws(
      () => compileDirectoryVfx(files, entryPath),
      (err: unknown) => err instanceof VfxInputError && err.detail.code === 'vfx.import',
    );
  }
}

const inputs = [
  { path: local, source: palSource },
  { path: entryPath, source: vfxSource },
];
const compiled = compileDirectoryWorkspace(config, inputs);
assert.deepEqual(compileNonWorldDirectory(config, inputs), compiled);
assert.ok(compiled.ok && compiled.products[0]?.kind === 'vfx');
const product = compiled.products[0];
assert.equal(auditVfx(product.vfx).passed, true);
assertWindingMatchesNormals(product.vfx.elements[0]!.mesh, 'vfx element mesh');
assert.equal(
  assertGlbWindingMatchesNormals(product.glb, 'vfx product'),
  product.vfx.stats.drawCalls,
);
assert.ok(compiled.warnings?.some((w) => w.code === 'vfx.bedrock.unsupported'));
const gltf = parseGlbJson(product.glb);
assert.ok(gltf.extensionsUsed?.includes('KHR_materials_unlit'));
assert.equal(gltf.materials![0]!.extras?.ashfoxBlendMode, 'additive');

// World entry fails closed on compileNonWorldDirectory and exportProducts catches errors.
const mixed = JSON.parse(config);
mixed.packages[0].manifest.entries.push({ name: 'island', path: 'worlds/island.ashfox' });
const worldFiles = [
  ...inputs,
  {
    path: 'assets/worlds/island.ashfox',
    source: `ashfox 1\nworld island {\n terrain { size = 64u; chunk_size = 32u; seed = 2; }\n region core { landform = continent; at = (0, 0); radius = 26; elevation = 32; climate = temperate; }\n}`,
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
    // Cold sync fails explicitly; rejected readiness and encode failures propagate.
    const cold = spawnSync(
      process.execPath,
      [
        '-e',
        "require('./scripts/tests/tsRegister').register();const m=require('./packages/engine-core/src/export/targets/gltf/mesh/meshopt');m.compressGltfWithMeshoptSync({binary:new Uint8Array(64),document:{asset:{version:'2.0',generator:'t'},scene:0,scenes:[{nodes:[]}],nodes:[],buffers:[{byteLength:64}],bufferViews:[{buffer:0,byteLength:64,target:34962}],accessors:[{bufferView:0,count:16,componentType:5126,type:'SCALAR'}]}})",
      ],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    assert.ok(cold.status !== 0 && /Meshopt encoder is not ready/.test(cold.stderr));
    const [origReady, origEncode] = [MeshoptEncoder.ready, MeshoptEncoder.encodeGltfBuffer];
    try {
      const rejected = Promise.reject(new Error('wasm init boom'));
      rejected.catch(() => undefined);
      MeshoptEncoder.ready = rejected;
      await assert.rejects(() => waitForMeshoptEncoder(), /wasm init boom/);
      MeshoptEncoder.ready = origReady;
      await waitForMeshoptEncoder();
      const sample = {
        binary: new Uint8Array(64),
        document: {
          asset: { version: '2.0' as const, generator: 't' },
          scene: 0 as const,
          scenes: [{ nodes: [] }],
          nodes: [],
          buffers: [{ byteLength: 64 }],
          bufferViews: [{ buffer: 0, byteLength: 64, target: 34962 as const }],
          accessors: [
            { bufferView: 0, count: 16, componentType: 5126 as const, type: 'SCALAR' as const },
          ],
        },
      };
      MeshoptEncoder.encodeGltfBuffer = () => {
        throw new Error('encode boom');
      };
      assert.throws(() => compressGltfWithMeshoptSync(sample), /encode boom/);
      await assert.rejects(() => compressGltfWithMeshopt(sample), /encode boom/);
    } finally {
      MeshoptEncoder.ready = origReady;
      MeshoptEncoder.encodeGltfBuffer = origEncode;
      await waitForMeshoptEncoder();
    }
  })(),
);
console.log('vfx end-to-end pipeline and glb validation ok');
