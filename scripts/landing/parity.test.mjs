import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));
const src = (rel) => JSON.stringify(path.join(repoRoot, rel));

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-parity-test-'));
try {
  const viewer = buildSync({
    entryPoints: ['scripts/landing/viewer.js'],
    absWorkingDir: repoRoot,
    bundle: true,
    write: false,
    metafile: true,
    loader: SDK_TEXT_LOADERS,
  });
  for (const { inputs } of Object.values(viewer.metafile.outputs)) {
    for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
      if (bytesInOutput) assert.doesNotMatch(file, /^packages\/engine-core\//u);
    }
  }
  for (const [file, input] of Object.entries(viewer.metafile.inputs)) {
    if (!file.startsWith('scripts/landing/')) continue;
    for (const { original } of input.imports) {
      assert.doesNotMatch(
        original,
        /packages\/|apps\/cli|engine-core|asset-build|\/build\//u,
        file,
      );
    }
  }
  for (const { id } of require('./catalog.js').ASSET_CATALOG) {
    assert.doesNotMatch(viewer.outputFiles[0].text, new RegExp(id.replaceAll('_', '[-_]'), 'iu'));
  }
  const outfile = path.join(tempDir, 'parity.bundle.mjs');
  buildSync({
    stdin: {
      contents: `
        import * as THREE from 'three';
        export { THREE };
        export { prepareAshfoxTemplate as renderCorePrepareTemplate, isAshfoxLoopClip, applyAshfoxLoop } from ${src('packages/render-core/src/index.ts')};
        export { bindEffect, prepareAshfoxTemplate, isAshfoxLoopClip as sdkIsAshfoxLoopClip, applyAshfoxLoop as sdkApplyAshfoxLoop } from ${src('packages/library/sdk/three/adapters/v185/index.ts')};
        export { encodeGlbContainer } from ${src('packages/engine-core/src/export/targets/gltf/mesh/glb.ts')};
        export { parseGlbBytes } from ${src('packages/render-core/src/glbLoad.ts')};
        export { loadGlbFromCache } from ${src('packages/render-core/src/glbCache.ts')};
        export { loadVfxGlbScene } from ${src('packages/render-core/src/glbVfx.ts')};
        export { compileVfxRecipe, emitVfxGlb, parseVfxSource, waitForMeshoptEncoder } from ${src('packages/engine-core/src/index.ts')};
      `,
      resolveDir: repoRoot,
      loader: 'js',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    absWorkingDir: repoRoot,
    loader: SDK_TEXT_LOADERS,
    logLevel: 'error',
  });
  const P = await import(pathToFileURL(outfile).href);
  const { THREE } = P;

  // 1. Preview vs shipped SDK material & loop-mode parity.
  const fixture = () => {
    const root = new THREE.Group();
    const add = (mat, ud = {}) => {
      mat.userData = ud;
      root.add(new THREE.Mesh(new THREE.BoxGeometry(), mat));
    };
    add(new THREE.MeshBasicMaterial(), { ashfoxBlendMode: 'additive' });
    add(new THREE.MeshBasicMaterial({ transparent: true }), {
      ashfoxBlendMode: 'blend',
    });
    add(new THREE.MeshStandardMaterial(), { KHR_materials_unlit: {} });
    add(new THREE.MeshStandardMaterial());
    return root;
  };
  const snapshot = (root) => {
    const out = [];
    root.traverse((o) => {
      if (!o.isMesh) return;
      const m = o.material;
      out.push({
        blending: m.blending,
        depthWrite: m.depthWrite,
        premultipliedAlpha: m.premultipliedAlpha,
        toneMapped: m.toneMapped,
      });
    });
    return out;
  };
  const preview = fixture();
  const shipped = fixture();
  P.renderCorePrepareTemplate(preview);
  P.prepareAshfoxTemplate(shipped);
  assert.deepEqual(snapshot(preview), snapshot(shipped));

  for (const ashfoxLoop of ['loop', 'once', 'hold_on_last_frame']) {
    const clip = Object.assign(new THREE.AnimationClip('c', 1, []), {
      userData: { ashfoxLoop },
    });
    assert.equal(P.isAshfoxLoopClip(clip), P.sdkIsAshfoxLoopClip(clip));
  }

  // 2. Real Meshopt-compressed GLB decoding parity between parseGlbBytes & loadGlbFromCache.
  globalThis.ProgressEvent ??= class extends Event {
    constructor(t, i) {
      super(t);
      Object.assign(this, i);
    }
  };
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const bytes = Buffer.from(positions.buffer);
  const { MeshoptEncoder } = createRequire(
    path.join(repoRoot, 'packages/engine-core/package.json'),
  )('meshoptimizer');
  await MeshoptEncoder.ready;
  const packed = MeshoptEncoder.encodeGltfBuffer(bytes, 3, 12, 'ATTRIBUTES');
  const glb = P.encodeGlbContainer(
    {
      asset: { version: '2.0' },
      extensionsUsed: ['EXT_meshopt_compression'],
      extensionsRequired: ['EXT_meshopt_compression'],
      buffers: [{ byteLength: packed.length }, { byteLength: bytes.length }],
      bufferViews: [
        {
          buffer: 1,
          byteLength: bytes.length,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteLength: packed.length,
              byteStride: 12,
              count: 3,
              mode: 'ATTRIBUTES',
            },
          },
        },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    },
    packed,
  );
  const glbUrl = `data:model/gltf-binary;base64,${Buffer.from(glb).toString('base64')}`;
  for (const { scene } of await Promise.all([P.parseGlbBytes(glb), P.loadGlbFromCache(glbUrl)])) {
    assert.deepEqual([...scene.children[0].geometry.attributes.position.array], [...positions]);
  }

  // 3. Compiled VFX GLB blend parity with shipped SDK.
  await P.waitForMeshoptEncoder();
  const paletteFile = path.join(repoRoot, 'packages/library/std/vfx/palettes.ashfox');
  const { palettes } = P.parseVfxSource(await readFile(paletteFile, 'utf8'), paletteFile);
  const state = await P.loadVfxGlbScene(
    P.emitVfxGlb(
      P.compileVfxRecipe({
        schema: 'ashfox 1',
        kind: 'vfx',
        name: 'parity_additive',
        durationSeconds: 0.5,
        fps: 30,
        loop: 'once',
        palette: palettes.EmberSolar,
        elements: [
          {
            id: 'slash',
            startTime: 0,
            endTime: 0.4,
            blendMode: 'additive',
            primitive: { kind: 'ring', innerRadius: 2, outerRadius: 6 },
            texture: P.parseVfxSource(
              'ashfox 1 vfx flat { palette { core = #ffffff; mid = #ffffff; edge = #ffffff;' +
                ' smoke = #ffffff; } resource flat : texture { color = core; alpha = 1; }' +
                ' element e : ring { blend = additive; texture flat {} } }',
              'flat.ashfox',
            ).recipe.elements[0].texture,
            colorRole: 'core',
            scaleCurve: [
              { t: 0, value: 0.7 },
              { t: 1, value: 1.1 },
            ],
            alphaCurve: [
              { t: 0, value: 1 },
              { t: 1, value: 0 },
            ],
          },
        ],
        emitters: [],
      }),
    ),
  );
  let checked = 0;
  state.root.traverse((o) => {
    const mode = o.isMesh && o.material?.userData?.ashfoxBlendMode;
    if (!mode) return;
    const ref = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    ref.material.userData = { ashfoxBlendMode: mode };
    P.prepareAshfoxTemplate(ref);
    assert.deepEqual(
      [o.material.blending, o.material.premultipliedAlpha],
      [ref.material.blending, ref.material.premultipliedAlpha],
    );
    checked += 1;
  });
  assert.ok(checked > 0);
  state.dispose();
  console.log('landing preview parity ok');
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
