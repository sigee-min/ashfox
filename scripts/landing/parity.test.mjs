import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The site viewer and its thumbnails interpret Ashfox glTF extras through
// render-core `glbPrepare.ts`; the generated SDK ships its own emitted copy. Both run here on
// the same fixture and must leave identical material and playback state (#R3-15, #R3-17).

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));
const src = (rel) => JSON.stringify(path.join(repoRoot, rel));

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-parity-test-'));
try {
  const outfile = path.join(tempDir, 'parity.bundle.mjs');
  buildSync({
    stdin: {
      contents: `
        import * as THREE from 'three';
        export { THREE };
        export {
          prepareAshfoxTemplate as renderCorePrepareTemplate,
          isAshfoxLoopClip,
          applyAshfoxLoop,
        } from ${src('packages/render-core/src/index.ts')};
        export {
          prepareAshfoxTemplate,
          isAshfoxLoopClip as sdkIsAshfoxLoopClip,
          applyAshfoxLoop as sdkApplyAshfoxLoop,
        } from ${src('packages/library/sdk/three/adapters/v185/index.ts')};
        export { createMotionController } from ${src('scripts/landing/viewer/controls.js')};
        export { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
        export { parseGlbBytes } from ${src('packages/render-core/src/glbLoad.ts')};
        export { loadGlbFromCache } from ${src('packages/render-core/src/glbCache.ts')};
        export { loadVfxGlbScene } from ${src('packages/render-core/src/glbVfx.ts')};
        export { compileVfxRecipe, emitVfxGlb, parseVfxSource } from ${src('packages/engine-core/src/index.ts')};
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

  const SDK = {
    prepareAshfoxTemplate: P.prepareAshfoxTemplate,
    isAshfoxLoopClip: P.sdkIsAshfoxLoopClip,
    applyAshfoxLoop: P.sdkApplyAshfoxLoop,
  };

  const fixture = () => {
    const root = new THREE.Group();
    const add = (mat, userData = {}) => {
      mat.userData = userData;
      root.add(new THREE.Mesh(new THREE.BoxGeometry(), mat));
    };
    add(new THREE.MeshBasicMaterial(), { ashfoxBlendMode: 'additive' });
    add(new THREE.MeshBasicMaterial({ transparent: true }), { ashfoxBlendMode: 'premul' });
    add(new THREE.MeshStandardMaterial(), { ashfoxBlendMode: 'blend' });
    add(new THREE.MeshStandardMaterial(), { KHR_materials_unlit: {} });
    add(new THREE.MeshStandardMaterial());
    const burst = new THREE.Group();
    burst.userData.ashfoxKind = 'vfx_burst_skin';
    burst.add(new THREE.SkinnedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    root.add(burst);
    return root;
  };
  const snapshot = (root) => {
    const out = [];
    root.traverse((obj) => {
      if (!obj.isMesh) return;
      const m = obj.material;
      out.push({
        blending: m.blending,
        transparent: m.transparent,
        depthWrite: m.depthWrite,
        premultipliedAlpha: m.premultipliedAlpha,
        toneMapped: m.toneMapped,
        frustumCulled: obj.frustumCulled,
      });
    });
    return out;
  };

  // 1. Material preparation: identical state, and the flags the engine relies on.
  {
    const preview = fixture();
    const shipped = fixture();
    P.renderCorePrepareTemplate(preview);
    SDK.prepareAshfoxTemplate(shipped);
    const state = snapshot(preview);
    assert.deepEqual(state, snapshot(shipped), 'preview and SDK material state differ');
    assert.equal(state[0].blending, THREE.AdditiveBlending);
    assert.equal(state[0].depthWrite, false);
    assert.equal(state[1].premultipliedAlpha, false);
    assert.equal(state[1].depthWrite, false);
    assert.equal(state[0].toneMapped, false, 'unlit VFX bypass tone mapping');
    assert.equal(state[3].toneMapped, false, 'KHR_materials_unlit bypasses tone mapping');
    assert.equal(state[4].toneMapped, true, 'lit materials stay tone-mapped');
    assert.equal(state[5].frustumCulled, false, 'skinned bursts are never culled');
  }

  // 2. Clip loop mode: only "loop" repeats; once and hold clamp on the last frame.
  for (const ashfoxLoop of ['loop', 'once', 'hold_on_last_frame', undefined]) {
    const clip = new THREE.AnimationClip('c', 1, []);
    if (ashfoxLoop) clip.userData.ashfoxLoop = ashfoxLoop;
    const loop = P.isAshfoxLoopClip(clip);
    assert.equal(loop, SDK.isAshfoxLoopClip(clip), `loop decision for ${ashfoxLoop}`);
    const mixer = new THREE.AnimationMixer(new THREE.Group());
    const a = mixer.clipAction(clip);
    const b = mixer.clipAction(new THREE.AnimationClip('d', 1, []));
    P.applyAshfoxLoop(a, loop);
    SDK.applyAshfoxLoop(b, loop);
    assert.deepEqual([a.loop, a.clampWhenFinished], [b.loop, b.clampWhenFinished]);
    assert.equal(a.loop, ashfoxLoop === 'loop' ? THREE.LoopRepeat : THREE.LoopOnce);
  }

  // 3. The site viewer's motion controller holds the last frame of a one-shot clip.
  {
    const root = new THREE.Group();
    const node = new THREE.Group();
    node.name = 'arm';
    root.add(node);
    const once = new THREE.AnimationClip('death', 1, [
      new THREE.VectorKeyframeTrack('arm.position', [0, 1], [0, 0, 0, 0, 5, 0]),
    ]);
    once.userData.ashfoxLoop = 'hold_on_last_frame';
    const ctrl = P.createMotionController({ matches: false });
    ctrl.attach(root, [once]);
    ctrl.update(1.5);
    assert.equal(node.position.y, 5, 'one-shot clip holds its last frame instead of looping');
    let state = ctrl.getState();
    assert.deepEqual([state.playing, state.time, state.progress], [false, 1, 1], 'ended clip');
    ctrl.setPlaying(true);
    ctrl.update(0.5);
    assert.ok(Math.abs(node.position.y - 2.5) < 1e-9, 'playing an ended clip starts it over');
    ctrl.seek(0.3);
    ctrl.update(0.2);
    state = ctrl.getState();
    assert.ok(Math.abs(state.progress - 0.5) < 1e-9, 'playback resumes after a seek');
    ctrl.update(1);
    ctrl.seek(0.3);
    ctrl.setPlaying(true);
    ctrl.update(0.2);
    assert.ok(Math.abs(node.position.y - 2.5) < 1e-9, 'a finished clip scrubs and plays on');
    ctrl.dispose();
  }

  // 4. The viewer cache prepares every loaded scene.
  {
    // three's FileLoader reports progress for the embedded buffer with the DOM ProgressEvent.
    globalThis.ProgressEvent ??= class extends Event {
      constructor(type, init) {
        super(type);
        Object.assign(this, init);
      }
    };
    const bytes = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
    const gltf = {
      asset: { version: '2.0' },
      buffers: [
        {
          byteLength: bytes.length,
          uri: `data:application/octet-stream;base64,${bytes.toString('base64')}`,
        },
      ],
      bufferViews: [{ buffer: 0, byteLength: bytes.length }],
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
      materials: [
        { extras: { ashfoxBlendMode: 'additive' } },
        { extensions: { KHR_materials_unlit: {} } },
      ],
      extensionsUsed: ['KHR_materials_unlit'],
      meshes: [
        { primitives: [{ attributes: { POSITION: 0 }, material: 0 }] },
        { primitives: [{ attributes: { POSITION: 0 }, material: 1 }] },
      ],
      nodes: [{ mesh: 0 }, { mesh: 1 }],
      scenes: [{ nodes: [0, 1] }],
      scene: 0,
    };
    const url = `data:model/gltf+json;base64,${Buffer.from(JSON.stringify(gltf)).toString('base64')}`;
    const ready = P.MeshoptDecoder.ready;
    const failure = new Error('decoder startup failed');
    try {
      P.MeshoptDecoder.ready = Promise.reject(failure);
      await Promise.all([
        assert.rejects(P.parseGlbBytes(Buffer.from(JSON.stringify(gltf))), failure),
        assert.rejects(P.loadGlbFromCache(url), failure),
      ]);
    } finally {
      P.MeshoptDecoder.ready = ready;
    }
    const [loaded, cached] = await Promise.all([P.loadGlbFromCache(url), P.loadGlbFromCache(url)]);
    assert.deepEqual(snapshot(loaded.scene), snapshot(cached.scene));
    const [additive, unlit] = snapshot(loaded.scene);
    assert.equal(additive.blending, THREE.AdditiveBlending, 'cache applies additive blending');
    assert.equal(additive.depthWrite, false);
    assert.equal(unlit.toneMapped, false, 'cache leaves unlit materials untone-mapped');
  }

  // 5. The observe VFX renderer (sheets, replay GIFs) blends exactly like the shipped SDK.
  const paletteFile = path.join(repoRoot, 'packages/library/std/vfx/palettes.ashfox');
  const { palettes } = P.parseVfxSource(await readFile(paletteFile, 'utf8'), paletteFile);
  const vfxRecipes = [
    {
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
          texture: { kind: 'ring_wave', width: 32, height: 32, blendMode: 'additive', seed: 1 },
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
      emitters: [
        {
          id: 'sparks',
          startTime: 0,
          endTime: 0.4,
          seed: 7,
          count: 8,
          shape: 'point',
          particle: 'shard',
          speedMin: 4,
          speedMax: 8,
          lifeMin: 0.2,
          lifeMax: 0.4,
          sizeOverLife: [
            { t: 0, value: 1 },
            { t: 1, value: 0 },
          ],
          colorOverLife: ['core', 'mid', 'edge'],
          blendMode: 'blend',
        },
      ],
    },
  ];
  for (const recipe of vfxRecipes) {
    const vfx = P.compileVfxRecipe(recipe);
    const state = await P.loadVfxGlbScene(P.emitVfxGlb(vfx));
    const materials = [];
    state.root.traverse((obj) => {
      if (!obj.isMesh) return;
      const blendMode = obj.material?.userData?.ashfoxBlendMode;
      if (blendMode) materials.push([blendMode, obj.material]);
    });
    assert.ok(materials.length > 0, `${recipe.name}: GLB carries ashfoxBlendMode materials`);
    for (const [blendMode, material] of materials) {
      const shipped = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
      shipped.material.userData = { ashfoxBlendMode: blendMode };
      SDK.prepareAshfoxTemplate(shipped);
      assert.deepEqual(
        [material.blending, material.premultipliedAlpha],
        [shipped.material.blending, shipped.material.premultipliedAlpha],
        `${recipe.name}: ${blendMode} blend differs between observe and the SDK`,
      );
    }
    state.dispose();
  }
  console.log('landing preview parity ok');
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
