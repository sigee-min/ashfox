import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { build, buildSync } = require('esbuild');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));

const bundleModule = async (tempDir, name, source, plugins = []) => {
  const outfile = path.join(tempDir, `${name}.bundle.mjs`);
  const options = {
    stdin: { contents: source, resolveDir: repoRoot, loader: 'js' },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    absWorkingDir: repoRoot,
    loader: SDK_TEXT_LOADERS,
    ...(plugins.length ? { plugins } : {}),
  };
  if (plugins.length) await build(options);
  else buildSync(options);
  return import(pathToFileURL(outfile).href);
};

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-viewer-test-'));
try {
  const {
    THREE,
    collectGltfExpressionVariants,
    resetGltfExpressionVariants,
    loadModelGlbScene,
    createGroundContactShadow,
    createMotionController,
    computeRenderedSceneBounds,
    framePerspectiveOptically,
    GLTFLoader,
    MeshoptDecoder,
    sharedTexturePlugin,
    groundContactY,
  } = await bundleModule(
    tempDir,
    'harness',
    `
      import * as THREE from 'three';
      export { THREE };
      export {
        collectGltfExpressionVariants,
        resetGltfExpressionVariants,
      } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/expressionPose.ts'))};
      export { loadModelGlbScene } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/glbModel.ts'))};
      export { createGroundContactShadow } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/viewportEnvironment.ts'))};
      export { createPlaybackController as createMotionController } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/viewer/playback.ts'))};
      export {
        computeRenderedSceneBounds,
        framePerspectiveOptically,
      } from ${JSON.stringify(path.join(repoRoot, 'packages/library/sdk/three/adapters/v185/index.ts'))};
      export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
      export { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
      export { sharedTexturePlugin } from ${JSON.stringify(path.join(repoRoot, 'packages/library/sdk/three/adapters/v185/index.ts'))};
      export { groundContactY } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/viewportEnvironment.ts'))};
    `,
  );

  {
    const root = new THREE.Group();
    const tagNeutral = new THREE.Group();
    tagNeutral.name = 'foxrootface_neutral';
    tagNeutral.userData = {
      ashfoxId: 'fox/root/face/neutral',
      ashfoxTags: ['expression-variant', 'expression-slot:fox/root/face', 'expression:dawn'],
    };
    const tagBlink = new THREE.Group();
    tagBlink.name = 'foxrootface_blink';
    tagBlink.userData = {
      ashfoxId: 'fox/root/face/blink',
      ashfoxTags: ['expression-variant', 'expression-slot:fox/root/face', 'expression:blink'],
    };
    tagBlink.scale.setScalar(0);
    const vgNeutral = new THREE.Group();
    vgNeutral.name = 'headvariant_groupneutralleft';
    vgNeutral.userData = { name: 'head/variant_group/neutral/left' };
    const vgBlink = new THREE.Group();
    vgBlink.name = 'headvariant_groupblinkleft';
    vgBlink.userData = { name: 'head/variant_group/blink/left' };
    const exprAlert = new THREE.Group();
    exprAlert.name = 'head_expression_alert';
    const exprNeutral = new THREE.Group();
    exprNeutral.name = 'head_expression_neutral_right';
    const exprContainer = new THREE.Group();
    exprContainer.name = 'head/expression';
    const bone = new THREE.Group();
    bone.name = 'head';

    root.add(tagNeutral, tagBlink, vgNeutral, vgBlink, exprAlert, exprNeutral, exprContainer, bone);

    const captured = collectGltfExpressionVariants(root);
    assert.deepEqual(
      captured.map(({ object, isNeutral }) => [object, isNeutral]),
      [
        [tagNeutral, true],
        [tagBlink, false],
      ],
    );
    for (const node of [tagNeutral, tagBlink, vgNeutral, vgBlink, exprAlert, exprNeutral]) {
      node.scale.set(0.4, 0.4, 0.4);
    }
    bone.scale.set(2, 2, 2);
    const resetCount = resetGltfExpressionVariants(captured);
    assert.equal(resetCount, 2);
    assert.deepEqual(tagNeutral.scale.toArray(), [1, 1, 1]);
    assert.deepEqual(tagBlink.scale.toArray(), [0, 0, 0]);
    assert.deepEqual(vgNeutral.scale.toArray(), [0.4, 0.4, 0.4]);
    assert.deepEqual(vgBlink.scale.toArray(), [0.4, 0.4, 0.4]);
    assert.deepEqual(exprAlert.scale.toArray(), [0.4, 0.4, 0.4]);
    assert.deepEqual(exprNeutral.scale.toArray(), [0.4, 0.4, 0.4]);
    assert.deepEqual(bone.scale.toArray(), [2, 2, 2]);
  }

  // 2. Motion controller clip switching (climbing_gecko tail_wag -> quad_idle / quad_trot)
  {
    const makeFoxScene = () => {
      const root = new THREE.Group();
      const neutral = new THREE.Group();
      neutral.name = 'foxrootbodyneckheadfaceneutral';
      neutral.userData = {
        name: 'fox/root/body/neck/head/face/neutral',
        ashfoxId: 'fox/root/body/neck/head/face/neutral',
        ashfoxTags: [
          'expression-variant',
          'expression-slot:fox/root/body/neck/head/face',
          'expression:neutral',
        ],
      };
      const blink = new THREE.Group();
      blink.name = 'foxrootbodyneckheadfaceblink';
      blink.userData = {
        name: 'fox/root/body/neck/head/face/blink',
        ashfoxId: 'fox/root/body/neck/head/face/blink',
        ashfoxTags: [
          'expression-variant',
          'expression-slot:fox/root/body/neck/head/face',
          'expression:blink',
        ],
      };
      blink.scale.set(0, 0, 0);
      const alert = new THREE.Group();
      alert.name = 'foxrootbodyneckheadfacealert';
      alert.userData = {
        name: 'fox/root/body/neck/head/face/alert',
        ashfoxId: 'fox/root/body/neck/head/face/alert',
        ashfoxTags: [
          'expression-variant',
          'expression-slot:fox/root/body/neck/head/face',
          'expression:alert',
        ],
      };
      alert.scale.set(0, 0, 0);
      const leg = new THREE.Group();
      leg.name = 'leg';
      root.add(neutral, blink, alert, leg);

      const tailWag = new THREE.AnimationClip('tail_wag', 2.4, [
        new THREE.VectorKeyframeTrack(
          'foxrootbodyneckheadfaceneutral.scale',
          [0, 0.8, 1.4, 1.9, 2.05],
          [1, 1, 1, 0, 0, 0, 1, 1, 1, 0, 0, 0, 1, 1, 1],
          THREE.InterpolateDiscrete,
        ),
        new THREE.VectorKeyframeTrack(
          'foxrootbodyneckheadfacealert.scale',
          [0, 0.8, 1.4, 2.4],
          [0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0],
          THREE.InterpolateDiscrete,
        ),
        new THREE.VectorKeyframeTrack(
          'foxrootbodyneckheadfaceblink.scale',
          [0, 1.9, 2.05, 2.4],
          [0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0],
          THREE.InterpolateDiscrete,
        ),
        new THREE.VectorKeyframeTrack('leg.position', [0, 1.2, 2.4], [0, 0, 0, 0, 1, 0, 0, 0, 0]),
      ]);
      const quadIdle = new THREE.AnimationClip('quad_idle', 2.0, [
        new THREE.VectorKeyframeTrack(
          'leg.position',
          [0, 1.0, 2.0],
          [0, 0, 0, 0, 0.25, 0, 0, 0, 0],
        ),
      ]);
      const quadTrot = new THREE.AnimationClip('quad_trot', 1.0, [
        new THREE.VectorKeyframeTrack('leg.position', [0, 0.5, 1.0], [0, 0, 0, 0, 0.5, 0, 0, 0, 0]),
      ]);
      return { root, neutral, blink, alert, clips: [quadIdle, quadTrot, tailWag] };
    };

    {
      const { root, neutral, blink, alert, clips } = makeFoxScene();
      const ctrl = createMotionController({ matches: false });
      ctrl.attach(root, clips);
      ctrl.select('tail_wag', true, true);
      ctrl.update(1.95);
      assert.deepEqual(neutral.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(blink.scale.toArray(), [1, 1, 1]);

      ctrl.select('quad_idle', true, false);
      assert.deepEqual(neutral.scale.toArray(), [1, 1, 1]);
      assert.deepEqual(blink.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(alert.scale.toArray(), [0, 0, 0]);

      ctrl.update(0.05);
      assert.deepEqual(neutral.scale.toArray(), [1, 1, 1]);
      assert.deepEqual(blink.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(alert.scale.toArray(), [0, 0, 0]);
      ctrl.update(0.3);
      assert.deepEqual(neutral.scale.toArray(), [1, 1, 1]);
      assert.deepEqual(blink.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(alert.scale.toArray(), [0, 0, 0]);
      ctrl.dispose();
    }

    // Case B: paused + seek mid-alert -> switch to quad_trot (both reduced & normal)
    for (const reduced of [false, true]) {
      const { root, neutral, blink, alert, clips } = makeFoxScene();
      const ctrl = createMotionController({ matches: reduced });
      ctrl.attach(root, clips);
      ctrl.select('tail_wag', true, false);
      ctrl.setPlaying(false);
      ctrl.seek(1.0 / 2.4);
      assert.deepEqual(neutral.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(alert.scale.toArray(), [1, 1, 1]);

      ctrl.select('quad_trot', false, false);
      assert.deepEqual(neutral.scale.toArray(), [1, 1, 1]);
      assert.deepEqual(blink.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(alert.scale.toArray(), [0, 0, 0]);

      ctrl.seek(0.5);
      assert.deepEqual(neutral.scale.toArray(), [1, 1, 1]);
      assert.deepEqual(blink.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(alert.scale.toArray(), [0, 0, 0]);
      ctrl.dispose();
    }

    // Case C: replay mid-blink restores neutral at t=0
    {
      const { root, neutral, blink, alert, clips } = makeFoxScene();
      const ctrl = createMotionController({ matches: false });
      ctrl.attach(root, clips);
      ctrl.select('tail_wag', true, true);
      ctrl.update(1.95);
      assert.deepEqual(blink.scale.toArray(), [1, 1, 1]);
      ctrl.replay();
      assert.deepEqual(neutral.scale.toArray(), [1, 1, 1]);
      assert.deepEqual(blink.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(alert.scale.toArray(), [0, 0, 0]);
      ctrl.dispose();
    }

    // Case D: immediate pause + seek during fadeIn crossfade evaluates scrubbed expression at 100% weight
    {
      const { root, neutral, blink, alert, clips } = makeFoxScene();
      const ctrl = createMotionController({ matches: false });
      ctrl.attach(root, clips);
      ctrl.select('tail_wag', true, false);
      ctrl.setPlaying(false);
      ctrl.seek(1.95 / 2.4);
      assert.deepEqual(neutral.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(blink.scale.toArray(), [1, 1, 1]);
      ctrl.select('quad_idle', true, false);
      assert.deepEqual(neutral.scale.toArray(), [1, 1, 1]);
      assert.deepEqual(blink.scale.toArray(), [0, 0, 0]);
      assert.deepEqual(alert.scale.toArray(), [0, 0, 0]);
      ctrl.dispose();
    }
  }

  // 3. ProjectDocument canonical GLB AnimationMixer pose consistency check
  {
    const noFace = { enabled: false, textureId: null };
    const frontFace = { enabled: true, textureId: null };
    const exprPlane = (name, scale) => ({
      id: `face/${name}`,
      kind: 'plane',
      name: `face/${name}`,
      parentId: 'head',
      transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale, pivot: [0, 0, 0] },
      visible: true,
      tags: ['expression-variant', 'expression-slot:face', `expression:${name}`],
      coverageId: `cov/${name}`,
      size: [1, 1],
      basis: { uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1], orientation: 'normal' },
      sidedness: 'front',
      faces: { front: frontFace, back: noFace },
    });
    const doc = {
      schemaVersion: 1,
      id: 'fox_expr_test',
      name: 'fox_expr_test',
      revision: '1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      settings: {
        forward: 'north',
        textureResolution: { width: 16, height: 16 },
        surfacePixelDensity: 1,
        coordinateSystem: {
          up: 'y',
          handedness: 'right',
          unit: 'pixel',
          rotationUnit: 'degree',
          rotationOrder: 'xyz',
        },
      },
      textures: {},
      scene: {
        roots: ['head'],
        nodes: {
          head: {
            id: 'head',
            kind: 'bone',
            name: 'head',
            parentId: null,
            transform: {
              position: [0, 0, 0],
              rotation: [0, 0, 0],
              scale: [1, 1, 1],
              pivot: [0, 0, 0],
            },
            canonicalFrame: {
              origin: [0, 0, 0],
              xAxis: [1, 0, 0],
              yAxis: [0, 1, 0],
              zAxis: [0, 0, 1],
              determinant: 1,
              rotation: [0, 0, 0],
            },
            visible: true,
          },
          'face/neutral': exprPlane('neutral', [1, 1, 1]),
          'face/blink': exprPlane('blink', [0, 0, 0]),
        },
      },
      animations: {
        tail_wag: {
          id: 'tail_wag',
          name: 'tail_wag',
          durationSeconds: 2.4,
          fps: 24,
          loop: 'loop',
          channels: {
            neutralScale: {
              id: 'neutralScale',
              targetNodeId: 'face/neutral',
              property: 'scale',
              keys: [
                { id: 'k0', timeSeconds: 0, value: [1, 1, 1], interpolation: 'step' },
                { id: 'k1', timeSeconds: 1.9, value: [0, 0, 0], interpolation: 'step' },
              ],
            },
            blinkScale: {
              id: 'blinkScale',
              targetNodeId: 'face/blink',
              property: 'scale',
              keys: [
                { id: 'bk0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'step' },
                { id: 'bk1', timeSeconds: 1.9, value: [1, 1, 1], interpolation: 'step' },
              ],
            },
          },
          triggers: {},
        },
        quad_idle: {
          id: 'quad_idle',
          name: 'quad_idle',
          durationSeconds: 2.0,
          fps: 24,
          loop: 'loop',
          channels: {},
          triggers: {},
        },
      },
    };
    const model = await loadModelGlbScene(doc, { showTextures: false });
    model.poseAt('tail_wag', 1.95);
    assert.deepEqual(model.objectsByAshfoxId.get('face/neutral').scale.toArray(), [0, 0, 0]);
    assert.deepEqual(model.objectsByAshfoxId.get('face/blink').scale.toArray(), [1, 1, 1]);
    model.poseAt('quad_idle', 0.2);
    assert.deepEqual(model.objectsByAshfoxId.get('face/neutral').scale.toArray(), [1, 1, 1]);
    assert.deepEqual(model.objectsByAshfoxId.get('face/blink').scale.toArray(), [0, 0, 0]);
    assert.deepEqual(
      collectGltfExpressionVariants(model.root).map((t) => t.isNeutral),
      [false, true],
    );
    model.dispose();
  }

  // World chunks reference one atlas PNG by URI: each parse must reuse the same texture
  // until it is disposed, and keep the glTF sampler.
  {
    globalThis.self ??= globalThis; // GLTFLoader reads self.URL; node has no self.
    const decoded = [];
    const manager = new THREE.LoadingManager();
    manager.addHandler(/\.png$/, {
      load: (url, onLoad) => {
        decoded.push(url);
        onLoad(new THREE.Texture());
      },
    });
    await MeshoptDecoder.ready;
    const loader = new GLTFLoader(manager)
      .setMeshoptDecoder(MeshoptDecoder)
      .register(sharedTexturePlugin);
    const doc = JSON.stringify({
      asset: { version: '2.0' },
      images: [{ uri: 'textures/terrain_base.png' }],
      samplers: [{ magFilter: 9728, minFilter: 9986, wrapS: 10497, wrapT: 10497 }],
      textures: [{ source: 0, sampler: 0 }],
    });
    const atlas = async (dir) =>
      (await loader.parseAsync(doc, `https://example.test/${dir}/`)).parser.getDependency(
        'texture',
        0,
      );
    const first = await atlas('chunks');
    assert.equal(await atlas('chunks'), first, 'same atlas URL must share one texture');
    assert.equal(first.flipY, false);
    assert.equal(first.magFilter, THREE.NearestFilter);
    assert.equal(first.minFilter, THREE.NearestMipmapLinearFilter);
    assert.notEqual(await atlas('other'), first, 'a different URL is a different texture');
    first.dispose();
    assert.notEqual(await atlas('chunks'), first, 'a disposed atlas leaves the cache');
    assert.equal(decoded.length, 3);
  }

  // 4. Quantized SkinnedMesh bounds recomputation & optical NDC centering
  {
    const s = (bit, i) => (i & bit ? 32767 : -32767);
    const qPos = Array.from({ length: 8 }, (_, i) => [s(1, i), s(2, i), s(4, i)]).flat();
    const wArr = Array.from({ length: 8 }, () => [1, 0, 0, 0]).flat();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Int16BufferAttribute(qPos, 3, true));
    geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Array(32).fill(0), 4));
    geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(wArr, 4));
    const bone = new THREE.Bone();
    const inv = new THREE.Matrix4().compose(
      new THREE.Vector3(0, 0.96, 0),
      new THREE.Quaternion(),
      new THREE.Vector3(0.3, 0.96, 0.3),
    );
    const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshBasicMaterial());
    mesh.add(bone);
    mesh.bind(new THREE.Skeleton([bone], [inv]), new THREE.Matrix4());
    mesh.computeBoundingBox(); // pre-populate stale bind-pose box
    const skinRoot = new THREE.Group();
    const zeroVar = new THREE.Mesh(
      new THREE.BoxGeometry(10, 50, 10),
      new THREE.MeshBasicMaterial(),
    );
    zeroVar.scale.set(0, 0, 0);
    const lod1 = new THREE.Mesh(new THREE.BoxGeometry(10, 50, 10), new THREE.MeshBasicMaterial());
    lod1.name = 'body_LOD1';
    lod1.visible = false;
    skinRoot.add(mesh, zeroVar, lod1);
    const b0 = computeRenderedSceneBounds(skinRoot);
    assert.ok(Math.abs(b0.min.y) < 1e-3 && Math.abs(b0.max.y - 1.92) < 1e-3);
    assert.ok(Math.abs(b0.getCenter(new THREE.Vector3()).y - 0.96) < 1e-3);
    bone.position.y = 1.0;
    const b1 = computeRenderedSceneBounds(skinRoot);
    assert.ok(Math.abs(b1.min.y - 1.0) < 1e-3 && Math.abs(b1.max.y - 2.92) < 1e-3);
    const cam = new THREE.PerspectiveCamera(34, 640 / 480, 0.05, 500);
    framePerspectiveOptically(cam, b0, { azimuth: Math.PI + 0.65, elevation: 0.34, padding: 1.14 });
    const ndc = [b0.min.x, b0.max.x].flatMap((x) =>
      [b0.min.y, b0.max.y].flatMap((y) =>
        [b0.min.z, b0.max.z].map((z) => new THREE.Vector3(x, y, z).project(cam)),
      ),
    );
    const [minX, maxX] = [Math.min(...ndc.map((p) => p.x)), Math.max(...ndc.map((p) => p.x))];
    const [minY, maxY] = [Math.min(...ndc.map((p) => p.y)), Math.max(...ndc.map((p) => p.y))];
    assert.ok(minX >= -0.88 && maxX <= 0.88 && minY >= -0.88 && maxY <= 0.88);
    assert.ok(Math.abs((minX + maxX) * 0.5) < 0.01 && Math.abs((minY + maxY) * 0.5) < 0.02);
    const parentGrp = new THREE.Group();
    parentGrp.add(skinRoot);
    parentGrp.position.set(2, 3, 0);
    const b2 = computeRenderedSceneBounds(skinRoot);
    assert.ok(Math.abs(b2.min.x - 1.7) < 1e-3 && Math.abs(b2.min.y - 4.0) < 1e-3);
  }

  await (await import('./leaseTest.mjs')).runViewerLeaseTests();
  const { createStudioStage } = await bundleModule(
    tempDir,
    'stage',
    `export { createStudioStage } from ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer/scene.js'))};`,
    [
      {
        name: 'stub-studio-env',
        setup(build) {
          const vpPath = path.join(repoRoot, 'packages/render-core/src/viewportEnvironment.ts');
          build.onResolve({ filter: /viewportEnvironment\.ts$/ }, (args) =>
            args.namespace === 'stub-vp' ? undefined : { path: 'stub-vp', namespace: 'stub-vp' },
          );
          build.onLoad({ filter: /.*/, namespace: 'stub-vp' }, () => ({
            resolveDir: repoRoot,
            loader: 'ts',
            contents: `
              export { createGroundContactShadow, fitDirectionalShadowBounds, groundContactY } from ${JSON.stringify(vpPath)};
              export const createStudioEnvironment = () => ({
                prepare() {},
                setCamera() {},
                render() {},
                setBackdrop() {},
                rebake() {},
                dispose() {},
              });
            `,
          }));
        },
      },
    ],
  );
  (await import('./groundTest.mjs')).runGroundContactShadowTests(THREE, createGroundContactShadow, {
    groundContactY,
    createStudioStage,
    computeRenderedSceneBounds,
  });
  console.log('viewer expression-variant clip-reset unit tests passed');
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
