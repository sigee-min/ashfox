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
  inspectGlbPerformance,
  parseGlbContainer,
  rasterizeCanonicalTexture,
} from '../../src';
import { clipTrackToClipStart } from '../../src/export/targets/gltf/vfx/clipStart';
import { VFX_UNIT_SCALE, type VfxEmitterSpec, type VfxRecipe } from '../../src/vfx/contract';
import { vfxClipSpans, vfxParticleLifeAt } from '../../src/vfx/particleLife';
import { registerTest } from '../support/pending';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';
import { assertGlbWindingMatchesNormals, assertWindingMatchesNormals } from '../support/winding';
import { assertValidGlb, parseGlbJson } from './fixture';
import { srgbFromHex, toLinear, linearChannelToSrgb } from '../../src/textures/colorSpace';

// 1. Verify 8-bit soft-alpha raster + PNG roundtrip
const softRaster = rasterizeCanonicalTexture(8, 8, {
  background: '#ffffff',
  backgroundAlpha: 64,
  alphaMode: 'soft',
  canvasDetails: [
    {
      id: 'core',
      color: '#ff8a24',
      alpha: 180,
      x: 2,
      y: 2,
      width: 4,
      height: 4,
    },
  ],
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
    assert.equal(
      assertGlbWindingMatchesNormals(product.glb, 'vfx product'),
      product.vfx.stats.drawCalls,
    );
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
    assert.ok(elNode.rotation && gltf.nodes[elNode.children[0]].mesh !== undefined);
    assert.equal(elNode.children.length, 1);
    assert.equal(gltf.skins, undefined);
    assert.equal(gltf.materials[0].extras.ashfoxEffect.pixels[6], 10);
    const channels = gltf.animations[0].channels as {
      target: { node: number; path: string };
    }[];
    for (const path of ['rotation', 'scale'])
      assert.ok(
        channels.some(
          (c) => c.target.node === gltf.nodes.indexOf(elNode) && c.target.path === path,
        ),
      );
    const burst = gltf.materials.find((m: { name: string }) => m.name.startsWith('vfx_burst_'))
      .extras.ashfoxEffect;
    assert.equal(burst.count, product.vfx.particleBursts[0]!.particleCount);
    assert.ok(
      Array.from(
        { length: burst.pixels[2] },
        (_, i) => burst.pixels.slice(8 + 4 * i, 11 + 4 * i) as number[],
      ).some(
        ([r, g, b]: number[]) =>
          linearChannelToSrgb(r!) > 0.65 &&
          linearChannelToSrgb(g!) < 0.25 &&
          linearChannelToSrgb(b!) < 0.1,
      ),
    );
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
    palette: {
      name: 'P',
      core: '#ffffff',
      mid: '#ff8822',
      edge: '#992211',
      smoke: '#332222',
    },
    elements: [
      {
        id: 'ring',
        startTime: 0,
        endTime: 0.5,
        blendMode: 'blend',
        primitive: { kind: 'ring', innerRadius: 2, outerRadius: 5 },
        texture: {
          kind: 'ring_wave',
          width: 32,
          height: 32,
          blendMode: 'blend',
          seed: 1,
          tintRole: 'mid',
        },
        colorRole: 'edge',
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
const tint = toLinear(srgbFromHex('#ff8822'));
const expected = toLinear(srgbFromHex('#992211')).map((v, i) => v * tint[i]!);
expected.forEach((v, i) =>
  assert.ok(Math.abs(zeroGltf.materials[0].pbrMetallicRoughness.baseColorFactor[i] - v) < 0.0001),
);
assert.equal(zeroGltf.materials[0].pbrMetallicRoughness.baseColorFactor[3], 0);
assert.ok(assertGlbWindingMatchesNormals(glbZero, 'vfx static glb') > 0);

const runMixed = () => {
  const workspace = JSON.parse(config);
  workspace.packages[0].manifest.entries.push({
    name: 'island',
    path: 'worlds/island.ashfox',
  });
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

// VFX clip-start wrapping & non-negative sampler inputs + loop t=0 evaluator parity.
const testVfxClipWrapping = (): void => {
  const near = (a: number, b: number, what: string) =>
    assert.ok(Math.abs(a - b) < 1e-5, `${what}: ${a} vs ${b}`);
  assert.deepEqual(
    clipTrackToClipStart([-1, 1, 2], [0, 0, 0, 4, 2, 0, 8, 8, 8], 3, 'LINEAR', false),
    {
      times: [0, 1, 2],
      values: [2, 1, 0, 4, 2, 0, 8, 8, 8],
    },
  );
  assert.deepEqual(
    clipTrackToClipStart([-2, -1, 0.5], [1, 1, 1, 0, 0, 0, 1, 1, 1], 3, 'STEP', false),
    {
      times: [0, 0.5],
      values: [0, 0, 0, 1, 1, 1],
    },
  );
  assert.deepEqual(clipTrackToClipStart([-3, -1], [1, 1, 1, 5, 5, 5], 3, 'LINEAR', false), {
    times: [0],
    values: [5, 5, 5],
  });
  assert.deepEqual(
    clipTrackToClipStart([-1, 0, 1], [9, 9, 9, 3, 3, 3, 1, 1, 1], 3, 'LINEAR', false),
    {
      times: [0, 1],
      values: [3, 3, 3, 1, 1, 1],
    },
  );
  const half = Math.SQRT1_2;
  assert.deepEqual(
    clipTrackToClipStart([-1, 1], [0, 0, 0, 1, 0, half, 0, half], 4, 'LINEAR', false).times,
    [0, 1],
  );
  const slerped = clipTrackToClipStart([-1, 1], [0, 0, 0, 1, 0, 1, 0, 0], 4, 'LINEAR', true);
  near(slerped.values[1]!, half, 'slerp y');
  near(slerped.values[3]!, half, 'slerp w');
  const kept = [0.2, 1];
  assert.equal(clipTrackToClipStart(kept, [1, 1, 1, 2, 2, 2], 3, 'STEP', false).times, kept);

  const loop = { durationSeconds: 1, loop: 'loop' } as const;
  const late = vfxClipSpans(1.2, 1.4, loop);
  assert.equal(late.length, 1);
  near(late[0]![0], 0.2, 'late start');
  near(late[0]![1], 0.4, 'late end');
  const seam = vfxClipSpans(0.8, 1.3, loop);
  assert.equal(seam.length, 2);
  near(seam[0]![0], 0, 'seam start');
  near(seam[0]![1], 0.3, 'seam end');

  const base = Object.values(compileShowcaseVfxRecipesCached()).find((r) => r.emitters.length > 0)!;
  const emitter: VfxEmitterSpec = {
    ...base.emitters[0]!,
    startTime: 0.3,
    endTime: 1,
    lifeMin: 0.5,
    lifeMax: 0.9,
    speedMin: 12,
    speedMax: 20,
    count: 32,
  };
  const recipe: VfxRecipe = {
    ...base,
    loop: 'loop',
    durationSeconds: 1,
    emitters: [emitter],
  };
  const compiled = compileVfxRecipe(recipe);
  const burst = compiled.particleBursts[0]!;
  const clip = { durationSeconds: recipe.durationSeconds, loop: recipe.loop };
  const early = burst.tracks.filter((t) => vfxParticleLifeAt(t, 0, clip) !== undefined);
  assert.ok(early.length > 0);
  const parsed = parseGlbContainer<{
    accessors: {
      bufferView: number;
      byteOffset?: number;
      count: number;
      type: string;
      min: number[];
    }[];
    bufferViews: { byteOffset?: number; byteStride?: number }[];
    animations: { samplers: { input: number }[] }[];
    materials: {
      name: string;
      extras: { ashfoxEffect: { pixels: number[] } };
    }[];
    skins?: unknown;
  }>(emitVfxGlb(compiled))!;
  const view = new DataView(
    parsed.binChunk.buffer,
    parsed.binChunk.byteOffset,
    parsed.binChunk.byteLength,
  );
  const floats = (index: number): number[] => {
    const acc = parsed.gltf.accessors[index]!;
    const bv = parsed.gltf.bufferViews[acc.bufferView]!;
    const width = { SCALAR: 1, VEC3: 3, VEC4: 4 }[acc.type as 'SCALAR' | 'VEC3' | 'VEC4'];
    const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const stride = bv.byteStride ?? width * 4;
    const out: number[] = [];
    for (let i = 0; i < acc.count; i += 1)
      for (let c = 0; c < width; c += 1)
        out.push(view.getFloat32(start + i * stride + c * 4, true));
    return out;
  };
  for (const sampler of parsed.gltf.animations[0]!.samplers) {
    assert.ok(parsed.gltf.accessors[sampler.input]!.min[0]! >= 0);
    assert.ok(floats(sampler.input).every((t) => t >= 0));
  }
  const evalPos = (times: readonly number[], values: readonly (readonly number[])[], t: number) => {
    if (t <= times[0]!) return values[0]!;
    for (let i = 0; i < times.length - 1; i += 1) {
      if (t > times[i + 1]!) continue;
      const u = (t - times[i]!) / (times[i + 1]! - times[i]!);
      return values[i]!.map((v, c) => v + (values[i + 1]![c]! - v) * u);
    }
    return values[values.length - 1]!;
  };
  const data = parsed.gltf.materials.find((m) => m.name === 'vfx_burst_' + burst.id)!.extras
    .ashfoxEffect.pixels;
  assert.equal(data[0], clip.durationSeconds);
  assert.equal(data[1], clip.durationSeconds);
  assert.equal(data[3], VFX_UNIT_SCALE);
  assert.equal(data[2], burst.paletteColors.length);
  assert.equal(parsed.gltf.skins, undefined);
  for (const track of early) {
    const offset = 8 + 4 * data[2]! + track.particleIndex * 8;
    const [start, scale, stop, birthTime, deathTime] = data.slice(offset, offset + 5) as [
      number,
      number,
      number,
      number,
      number,
    ];
    const unpack = (a: number, b: number) => {
      const frames = Array.from({ length: b - a }, (_, i) =>
        data.slice((a + i) * 4, (a + i + 1) * 4),
      );
      return {
        times: frames.map((f) => f[3]!),
        values: frames.map((f) => f.slice(0, 3)),
        interpolation: 'LINEAR',
      };
    };
    const position = unpack(start, scale);
    assert.deepEqual(position, track.position);
    assert.deepEqual(unpack(scale, stop), track.scale);
    assert.equal(birthTime, track.birthTime);
    assert.equal(deathTime, track.deathTime);
    for (const t of [0, 0.0001, 0.45, 0.9999, 1]) {
      const expected = evalPos(track.position.times, track.position.values, t);
      const actual = evalPos(position.times, position.values, t);
      expected.forEach((v, i) => near(actual[i]! * data[3]!, v * VFX_UNIT_SCALE, 'particle pos'));
      assert.equal(
        vfxParticleLifeAt({ birthTime, deathTime }, t, clip),
        vfxParticleLifeAt(track, t, clip),
      );
    }
  }
};

// VFX runtime optimization (instancing, single draw per element, stress count) & showcase gltf-validator.
const testVfxRuntimeOpt = async (): Promise<void> => {
  interface VfxDoc {
    nodes: {
      name?: string;
      mesh?: number;
      children?: number[];
      extras?: { ashfoxKind?: string };
    }[];
    meshes: {
      primitives: { attributes: Record<string, number>; material?: number }[];
    }[];
    skins?: unknown;
    accessors: { count: number }[];
    materials: unknown[];
    scenes: { nodes: number[] }[];
    animations: { channels: { target: { node: number; path: string } }[] }[];
  }
  const showcaseVfx = compileShowcaseVfxRecipesCached();
  const eddy = compileVfxRecipe(showcaseVfx.sand_eddy);
  const eddyGlb = emitVfxGlb(eddy);
  assert.deepEqual(emitVfxGlb(eddy), eddyGlb, 'instanced VFX GLB must be byte-stable');
  const doc = parseGlbJson<VfxDoc>(eddyGlb);
  const instances = doc.nodes.filter((n) => n.extras?.ashfoxKind === 'vfx_burst');
  const legacyDraws = eddy.particleBursts.reduce(
    (s, b) => s + b.tracks.length * Math.min(3, b.paletteColors.length),
    0,
  );
  assert.ok(
    instances.length > 0 && legacyDraws >= 20 && instances.length <= Math.ceil(legacyDraws * 0.05),
  );
  const parents = new Map<number, number>();
  doc.nodes.forEach((n, i) =>
    (n.children ?? []).forEach((c) => {
      assert.equal(parents.has(c), false);
      parents.set(c, i);
    }),
  );
  assert.equal(doc.skins, undefined);
  assert.equal(instances.length, eddy.particleBursts.length);
  for (const node of instances) {
    assert.ok(doc.scenes[0]!.nodes.includes(doc.nodes.indexOf(node)));
    const prim = doc.meshes[node.mesh!]!.primitives[0]!;
    assert.equal(doc.accessors[prim.attributes.POSITION!]!.count, 4);
    assert.equal(prim.attributes.JOINTS_0, undefined);
    assert.equal(prim.attributes.WEIGHTS_0, undefined);
  }
  assert.equal(
    new Set(instances.map((n) => doc.meshes[n.mesh!]!.primitives[0]!.material)).size,
    eddy.particleBursts.length,
  );
  const animPaths = new Map<number, Set<string>>();
  for (const ch of doc.animations[0]!.channels) {
    const set = animPaths.get(ch.target.node) ?? new Set<string>();
    assert.equal(set.has(ch.target.path), false);
    set.add(ch.target.path);
    animPaths.set(ch.target.node, set);
  }
  const assertSingleMesh = (d: VfxDoc, id: string, vertices: number) => {
    const nodes = d.nodes.filter((n) => n.name === 'vfx_el_' + id);
    assert.equal(nodes.length, 1);
    const prims = d.meshes[d.nodes[nodes[0]!.children![0]!]!.mesh!]!.primitives;
    assert.equal(prims.length, 1);
    assert.equal(d.accessors[prims[0]!.attributes.POSITION!]!.count, vertices);
    assert.equal(d.skins, undefined);
  };
  assertSingleMesh(doc, 'curl', eddy.elements.find((el) => el.id === 'curl')!.mesh.vertexCount);

  const fade = compileVfxRecipe({
    schema: 'ashfox 1',
    kind: 'vfx',
    name: 'fade_ring',
    durationSeconds: 0.5,
    fps: 30,
    loop: 'once',
    palette: {
      name: 'P',
      core: '#ffffff',
      mid: '#ff8822',
      edge: '#992211',
      smoke: '#332222',
    },
    elements: [
      {
        id: 'ring',
        startTime: 0,
        endTime: 0.5,
        blendMode: 'blend',
        primitive: { kind: 'ring', innerRadius: 2, outerRadius: 5 },
        texture: {
          kind: 'ring_wave',
          width: 32,
          height: 32,
          blendMode: 'blend',
          seed: 1,
        },
        colorRole: 'core',
        scaleCurve: [
          { t: 0, value: 1 },
          { t: 1, value: 1 },
        ],
        alphaCurve: [
          { t: 0, value: 1 },
          { t: 1, value: 0 },
        ],
      },
    ],
    emitters: [],
  });
  const fadeDoc = parseGlbJson<VfxDoc>(emitVfxGlb(fade));
  assert.equal(fadeDoc.materials.length, 1);
  assertSingleMesh(fadeDoc, 'ring', fade.elements[0]!.mesh.vertexCount);
  const fadePacket = (fadeDoc.materials[0] as { extras: { ashfoxEffect: { pixels: number[] } } })
    .extras.ashfoxEffect.pixels;
  assert.equal(fadePacket[2], fade.elements[0]!.alphaCurve.length);
  fade.elements[0]!.alphaCurve.forEach(({ t, value }, i) =>
    assert.deepEqual(fadePacket.slice(8 + i * 4, 10 + i * 4), [t, value]),
  );
  assert.equal(inspectGlbPerformance(emitVfxGlb(fade)).drawCalls, 1);
  assert.equal(inspectGlbPerformance(eddyGlb).drawCalls, eddy.elements.length + instances.length);

  const stress = compileVfxRecipe({
    ...showcaseVfx.sand_eddy,
    emitters: [{ ...showcaseVfx.sand_eddy.emitters[0]!, count: 97 }],
  });
  const stressDoc = parseGlbJson<VfxDoc>(emitVfxGlb(stress));
  assert.equal(stressDoc.meshes.length, stress.elements.length + 1);
  assert.equal(stressDoc.nodes.length, 2 * stress.elements.length + 1);
  assert.equal(stressDoc.skins, undefined);
  assert.equal(
    (
      stressDoc.materials.at(-1) as {
        extras: { ashfoxEffect: { count: number } };
      }
    ).extras.ashfoxEffect.count,
    97,
  );

  for (const [name, recipe] of Object.entries(showcaseVfx)) {
    await assertValidGlb(emitVfxGlb(compileVfxRecipe(recipe)), name, {
      allowWarnings: false,
    });
  }
};

testVfxClipWrapping();
registerTest(testVfxRuntimeOpt());
console.log('vfx end-to-end pipeline, clip wrapping and runtime opt ok');
