import { exportProducts } from '../../src/export/directoryCore';
import { compileDirectoryWorkspace } from '../../src/exports/workspace';
import { compileNonWorldDirectory } from '../../src/exports/nonWorld';
import { loadStdLibsCached } from '../support/stdlibs';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { resolveSettings } from '../../src/settings';
import { collectEntryClosure } from '../../src/project/directory/closure';
import { inspectNativeSource } from '../../src/project/directory/source';
import { compileDirectoryVfx } from '../../src/compiler/directory/vfx';
import { VfxInputError } from '../../src/project/vfx/contract';
import assert from 'node:assert/strict';
import {
  auditVfx,
  compileVfxRecipe,
  emitVfxGlb,
  encodeCanonicalPng,
  rasterizeCanonicalTexture,
} from '../../src';
import { assertGlbWindingMatchesNormals, assertWindingMatchesNormals } from '../support/winding';
import { linearChannelToSrgb } from '../../src/textures/colorSpace';

// 1. Verify 8-bit soft-alpha raster + PNG roundtrip
const softRaster = rasterizeCanonicalTexture(8, 8, {
  background: '#ffffff',
  backgroundAlpha: 64,
  alphaMode: 'soft',
  canvasDetails: [{ id: 'core', color: '#ff8a24', alpha: 180, x: 2, y: 2, width: 4, height: 4 }],
  alphaMasks: [],
});
assert.equal(softRaster.rgba.at(3), 64);
assert.equal(softRaster.rgba.at((2 * 8 + 2) * 4 + 3), 180);
const softPng = encodeCanonicalPng(softRaster);
assert.equal(softPng[0], 0x89);

// 2. Verify ashfox 1 vfx DSL -> directory compile -> GLB (KHR_materials_unlit) + specs
const config = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'vfx_pipe',
  packages: [
    {
      name: 'vfx_pipe',
      root: 'assets',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'spark_probe', path: 'vfx/spark_probe.ashfox' }],
        modules: [{ subpath: './palettes', path: 'module/palettes.ashfox' }],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [
    {
      name: 'spark_probe',
      entry: { packageName: 'vfx_pipe', entryName: 'spark_probe' },
      format: 'glb',
      directory: 'dist/vfx',
    },
  ],
});

const palSource = `ashfox 1
module palettes {
  export resource EmberSolar : palette {
    core = #fff7d6;
    mid = #ff8a24;
    edge = #b8250e;
    smoke = #3d2824;
  }
}
`;

const vfxSource = `ashfox 1
vfx spark_probe {
  import "../module/palettes.ashfox" as pal;

  duration = 0.65s;
  fps = 30;
  loop = once;
  palette = pal.EmberSolar;

  element main_slash : slash_arc {
    time = 0.10s..0.34s;
    blend = additive;
    radius = 7u..18u;
    arc = -75deg..95deg;
    pitch = 14deg;
    at = (0u, 2u, 0u);
    rotate = (15deg, 0deg, 0deg);
    spin = 90deg;
    texture slash_streak { posterize = 4; bristles = 60%; }
    dissolve directional_wipe { frames = 10; edge_glow = core; }
    scale = 0.85 -> 1.10 ease_out -> 1.18;
  }

  emitter sparks : voxel_burst {
    time = 0.13s..0.62s;
    seed = 42;
    count = 24;
    shape = cone(55deg, 3u);
    particle = shard;
    speed = 18u..34u;
    life = 0.25s..0.55s;
    gravity = -28u;
    drag = 1.4;
    turbulence = curl(1.8, 7u);
    ground { at = 0u; bounce = 45%; friction = 70%; }
    size_over_life = 1.2u -> 0.9u -> 0u;
    color_over_life = core -> mid -> edge;
  }
}
`;

const entryPath = 'assets/vfx/spark_probe.ashfox';
const relative = '../module/palettes.ashfox';
const local = 'assets/module/palettes.ashfox';
const virtual = 'library/std/vfx/palettes.ashfox';
for (const [specifier, expected] of [
  [relative, local],
  ['std/vfx/palettes', virtual],
  ['./missing.ashfox', null],
  [local, null],
  ['vfx_pipe/palettes', null],
  ['../module//palettes.ashfox', null],
  ['../../../assets/module/palettes.ashfox', null],
] as const) {
  const source = vfxSource.replace(relative, specifier);
  const files = new Map([
    [entryPath, { path: entryPath, source }],
    [local, { path: local, source: palSource }],
    [virtual, { path: virtual, source: palSource }],
  ]);
  const meta = new Map(
    [...files].map(([path, file]) => [path, inspectNativeSource(file.source, path)]),
  );
  const closure = collectEntryClosure(entryPath, JSON.parse(config).packages, meta);
  assert.equal(closure.ok, expected !== null, specifier);
  if (expected) {
    assert.ok(closure.ok);
    assert.deepEqual([...compileDirectoryVfx(files, entryPath).paths].sort(), closure.paths);
    assert.ok(closure.paths.includes(expected));
  } else {
    assert.throws(
      () => compileDirectoryVfx(files, entryPath),
      (error: unknown) => {
        assert.ok(error instanceof VfxInputError);
        assert.equal(error.detail.code, 'vfx.import');
        assert.equal(error.detail.file, entryPath);
        const span = error.detail.span!;
        assert.equal(source.slice(span.start.offset, span.end.offset), JSON.stringify(specifier));
        return true;
      },
    );
  }
}

const inputs = [
  { path: 'assets/module/palettes.ashfox', source: palSource },
  { path: 'assets/vfx/spark_probe.ashfox', source: vfxSource },
];
const compiled = compileDirectoryWorkspace(config, inputs);
const limited = compileNonWorldDirectory(config, inputs);
assert.deepEqual(limited, compiled);
assert.ok(limited.ok && Object.isFrozen(limited.products));
assert.ok(compiled.ok && Object.isFrozen(compiled.products));
const missing = compileDirectoryWorkspace(config, []);
assert.ok(!missing.ok && missing.diagnostics.length > 0);
assert.deepEqual(compileNonWorldDirectory(config, []), missing);
if (compiled.ok) {
  const product = compiled.products[0]!;
  assert.equal(product.kind, 'vfx');
  if (product.kind === 'vfx') {
    const audit = auditVfx(product.vfx);
    assert.equal(audit.passed, true, JSON.stringify(audit.hardGateFailures));
    assert.ok(product.glb.byteLength > 200 && product.glb.byteLength <= 150 * 1024);
    assertWindingMatchesNormals(product.vfx.elements[0]!.mesh, 'vfx element mesh');
    assert.equal(assertGlbWindingMatchesNormals(product.glb, 'vfx product'), 0);
    assert.equal(product.spec.kind, 'vfx');
    assert.equal(product.bedrock.particles.length, 1);
    assert.equal(product.bedrock.textures.length, 1);
    // The mesh element cannot ride a Bedrock particle: reported, never silently dropped.
    assert.ok(
      compiled.warnings?.some(
        (w) => w.code === 'vfx.bedrock.unsupported' && w.message.includes('element main_slash'),
      ),
    );
    // Check KHR_materials_unlit present in GLB JSON chunk
    const jsonLen = new DataView(product.glb.buffer, product.glb.byteOffset, 16).getUint32(
      12,
      true,
    );
    const gltf = JSON.parse(new TextDecoder().decode(product.glb.subarray(20, 20 + jsonLen)));
    assert.ok(gltf.extensionsUsed?.includes('KHR_materials_unlit'));
    assert.equal(gltf.materials[0].extras.ashfoxBlendMode, 'additive');
    const elNode = gltf.nodes.find((n: { name?: string }) => n.name === 'vfx_el_main_slash');
    assert.ok(elNode?.translation && Math.abs(elNode.translation[1] - 2 / 16) < 1e-5);
    assert.ok(elNode?.rotation && Array.isArray(elNode?.children) && elNode.children.length === 10);
    const animChannels = gltf.animations[0].channels as Array<{
      target: { node: number; path: string };
    }>;
    assert.ok(animChannels.some((c) => c.target.path === 'rotation'));
    assert.ok(
      animChannels.some((c) => c.target.path === 'scale' && c.target.node === elNode.children[1]),
    );
    const skinNode = (
      gltf.nodes as Array<{
        mesh?: number;
        skin?: number;
        extras?: { ashfoxKind?: string };
      }>
    ).find((n) => n.extras?.ashfoxKind === 'vfx_burst_skin');
    assert.ok(skinNode?.skin !== undefined, 'expected burst to emit a skinned chunk node');
    const colorAcc = gltf.accessors[gltf.meshes[skinNode!.mesh!].primitives[0].attributes.COLOR_0];
    const colorView = gltf.bufferViews[colorAcc.bufferView];
    const binStart = 20 + jsonLen + 8;
    const colorBytes = product.glb.subarray(
      binStart + (colorView.byteOffset ?? 0) + (colorAcc.byteOffset ?? 0),
      binStart + (colorView.byteOffset ?? 0) + (colorAcc.byteOffset ?? 0) + colorAcc.count * 4,
    );
    let hasEdgeColor = false;
    for (let i = 0; i < colorBytes.length; i += 4) {
      // COLOR_0 is linear; decode to the authored sRGB palette before matching it.
      const [r, g, b] = [colorBytes[i]!, colorBytes[i + 1]!, colorBytes[i + 2]!].map((c) =>
        linearChannelToSrgb(c / 255),
      ) as [number, number, number];
      if (r > 0.65 && g < 0.25 && b < 0.1) hasEdgeColor = true;
    }
    assert.ok(hasEdgeColor, 'expected burst GLB to emit late-life edge palette vertex color');
  }
}

// 3. Element alpha curves produce distinct GLBs and explicit alpha=0 sets baseColorFactor[3]=0
const makeAlphaVfx = (alphaCurve: { t: number; value: number }[]) =>
  compileVfxRecipe({
    schema: 'ashfox 1',
    kind: 'vfx',
    name: 'alpha_test',
    durationSeconds: 0.5,
    fps: 30,
    loop: 'once',
    palette: { name: 'P', core: '#ffffff', mid: '#ff8822', edge: '#992211', smoke: '#332222' },
    elements: [
      {
        id: 'ring',
        startTime: 0,
        endTime: 0.5,
        blendMode: 'blend',
        primitive: { kind: 'ring', innerRadius: 2, outerRadius: 5 },
        texture: { kind: 'ring_wave', width: 32, height: 32, blendMode: 'blend', seed: 1 },
        colorRole: 'core',
        scaleCurve: [
          { t: 0, value: 1 },
          { t: 1, value: 1 },
        ],
        alphaCurve,
      },
    ],
    emitters: [],
  });
const glbFade = emitVfxGlb(
  makeAlphaVfx([
    { t: 0, value: 1 },
    { t: 1, value: 0 },
  ]),
);
const glbZero = emitVfxGlb(
  makeAlphaVfx([
    { t: 0, value: 0 },
    { t: 1, value: 0 },
  ]),
);
assert.notEqual(Buffer.compare(glbFade, glbZero), 0);
const zeroLen = new DataView(glbZero.buffer, glbZero.byteOffset, 16).getUint32(12, true);
const zeroGltf = JSON.parse(new TextDecoder().decode(glbZero.subarray(20, 20 + zeroLen)));
assert.equal(zeroGltf.materials[0].pbrMetallicRoughness.baseColorFactor[3], 0);
assert.ok(assertGlbWindingMatchesNormals(glbZero, 'vfx static glb') > 0);

const runMixed = () => {
  const workspace = JSON.parse(config);
  workspace.packages[0].manifest.entries.push({ name: 'island', path: 'worlds/island.ashfox' });
  workspace.settings = { world: { floraDensity: 0.2 }, blocks: { tilePx: 64 } };
  const mixed = JSON.stringify(workspace);
  const files = [
    ...inputs,
    {
      path: 'assets/worlds/island.ashfox',
      source: `ashfox 1
world island {
 terrain { size = 64u; chunk_size = 32u; seed = 2; }
 region core { landform = continent; at = (0, 0); radius = 26; elevation = 32; climate = temperate; }
}`,
    },
  ];
  const libs = loadStdLibsCached();
  const override = { world: { floraDensity: 0.7 } };
  const rejected = compileNonWorldDirectory(mixed, files, libs, override);
  assert.ok(!rejected.ok);
  assert.match(rejected.diagnostics[0]!.message, /World entries require the world build entry/);
  const full = compileDirectoryWorkspace(mixed, files, libs, override);
  assert.ok(full.ok, full.ok ? '' : JSON.stringify(full.diagnostics));
  assert.ok(Object.isFrozen(full.products));
  const island = full.products.find((p) => p.kind === 'world')!;
  const spark = full.products.find((p) => p.kind === 'vfx')!;
  assert.equal(full.products.length, 2);
  assert.deepEqual(spark.glb, emitVfxGlb(spark.vfx));
  const baseline = buildWorldGltfBundle(
    island.world,
    resolveSettings(full.config.settings, override),
  );
  assert.deepEqual(island.bundle, baseline);
  assert.deepEqual(island.audit, evaluateWorldAudit(island.world, baseline));
  assert.deepEqual(
    full.products.map((p) => p.kind),
    ['world', 'vfx'],
  );
  const failed = exportProducts(full, () => {
    throw new Error('World export failure');
  });
  assert.ok(!failed.ok);
  assert.equal(failed.diagnostics.length, 1);
  assert.equal(failed.diagnostics[0]!.code, 'workspace.compile');
  assert.equal(failed.diagnostics[0]!.message, 'World export failure');
};
runMixed();

console.log('vfx end-to-end pipeline ok');
