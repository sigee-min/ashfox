import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const bundleModule = async (tempDir, name, source) => {
  const outfile = path.join(tempDir, `${name}.bundle.mjs`);
  buildSync({
    stdin: { contents: source, resolveDir: repoRoot, loader: 'js' },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    absWorkingDir: repoRoot,
  });
  return import(pathToFileURL(outfile).href);
};

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-viewer-world-test-'));
try {
  const { THREE, GLTFLoader, MeshoptDecoder, sharedTexturePlugin, loadWorldFromManifestUrl } =
    await bundleModule(
      tempDir,
      'harness',
      `
        import * as THREE from 'three';
        export { THREE };
        export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
        export { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
        export { sharedTexturePlugin } from ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer/sharedTextures.js'))};
        export { loadWorldFromManifestUrl } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/worldLoader.ts'))};
      `,
    );

  const seenFetch = [];
  const seenGlb = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seenFetch.push(String(url));
    if (String(url).includes('a.world.json')) {
      return new Response(
        JSON.stringify({
          id: 'a',
          size: 64,
          horizonFile: 'world_horizon.glb',
          chunks: [{ cx: 0, cz: 0 }],
        }),
        { status: 200 },
      );
    }
    return new Response(new Uint8Array(0), { status: 200 });
  };
  let bundleRes;
  try {
    bundleRes = await loadWorldFromManifestUrl(
      'https://cdn.example/worlds/a/a.world.json?v=hash999',
      {
        loadGlb: async (url) => {
          seenGlb.push(url);
          const g = new THREE.Group();
          if (url.includes('world_horizon.glb')) {
            // Quantized normalized [-1..1] mesh with node scale=96 (world span [-96..96], interior half=32).
            const geom = new THREE.BufferGeometry();
            geom.setAttribute(
              'position',
              new THREE.Float32BufferAttribute(
                [-0.1, 0, -0.1, 0.1, 0, -0.1, 0.1, 0, 0.1, 0.5, 0, 0.5, 1.0, 0, 0.5, 1.0, 0, 1.0],
                3,
              ),
            );
            geom.setIndex([0, 1, 2, 3, 4, 5]);
            const m = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
            m.scale.set(96, 1, 96);
            g.add(m);
          }
          return { scene: g };
        },
      },
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
  const hzMesh = bundleRes.scene.getObjectByName('world_horizon')?.children[0];
  assert.ok(
    hzMesh && hzMesh.visible === true && hzMesh.geometry.getIndex().count === 3,
    'quantized scaled horizon keeps exterior tri via matrixWorld',
  );
  assert.ok(seenGlb.includes('https://cdn.example/worlds/a/world_horizon.glb?v=hash999'));
  assert.ok(seenGlb.includes('https://cdn.example/worlds/a/chunks/c_0_0.glb?v=hash999'));
  assert.ok(seenFetch.includes('https://cdn.example/worlds/a/chunks/c_0_0.height.bin?v=hash999'));

  globalThis.self ??= globalThis;
  const vDecoded = [];
  const vManager = new THREE.LoadingManager();
  vManager.setURLModifier((u) =>
    /^(blob:|data:)/i.test(u) || u.includes('?') ? u : `${u}?v=hash999`,
  );
  vManager.addHandler(/\.png(\?|$)/, {
    load: (url, onLoad) => {
      vDecoded.push(url);
      onLoad(new THREE.Texture());
    },
  });
  const vLoader = new GLTFLoader(vManager)
    .setMeshoptDecoder(MeshoptDecoder)
    .register(sharedTexturePlugin);
  const texDoc = JSON.stringify({
    asset: { version: '2.0' },
    images: [{ uri: 'textures/terrain_base.png' }],
    textures: [{ source: 0 }],
  });
  await (
    await vLoader.parseAsync(texDoc, 'https://cdn.example/worlds/a/chunks/')
  ).parser.getDependency('texture', 0);
  assert.ok(
    vDecoded.includes('https://cdn.example/worlds/a/chunks/textures/terrain_base.png?v=hash999'),
  );
  console.log('viewer world cache-busting & horizon test passed');
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
