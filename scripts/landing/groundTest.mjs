import assert from 'node:assert/strict';
import { trackObjectDisposal } from './leaseDom.mjs';

/**
 * Verifies transformed bounds, contact placement, resizing, and resource disposal
 * on repeated model swaps across `createGroundContactShadow` and landing `createStudioStage`.
 */
export const runGroundContactShadowTests = ({
  THREE,
  createGroundContactShadow,
  groundContactY,
  createStudioStage,
  computeRenderedSceneBounds,
  defaultLook,
}) => {
  const makeBounds = (minY, maxY, halfX = 1, halfZ = 1, offsetX = 0, offsetZ = 0) =>
    new THREE.Box3(
      new THREE.Vector3(offsetX - halfX, minY, offsetZ - halfZ),
      new THREE.Vector3(offsetX + halfX, maxY, offsetZ + halfZ),
    );
  const makeModel = (w, h, d, x = 0, y = 0, z = 0) => {
    const root = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial());
    mesh.position.set(x, y + h / 2, z);
    root.add(mesh);
    root.updateMatrixWorld(true);
    return root;
  };
  const near = (actual, expected, eps = 1e-6) => assert.ok(Math.abs(actual - expected) < eps);
  const disposeMesh = (root) => {
    root.children[0].geometry.dispose();
    root.children[0].material.dispose();
  };

  // 1. Contact placement: grounded (|min.y| <= 0.08 -> -0.002) vs elevated (min.y - 0.003).
  for (const [minY, maxY, expectedY, label] of [
    [-0.04, 2.0, -0.002, 'grounded disc locked at y = -0.002'],
    [1.25, 3.0, 1.247, 'elevated disc anchored at bounds.min.y - 0.003'],
  ]) {
    const bounds = makeBounds(minY, maxY);
    near(groundContactY(bounds), expectedY);
    const shadow = createGroundContactShadow(bounds, { studioStage: true });
    assert.equal(shadow.object.name, 'ashfoxGroundContactShadow');
    assert.equal(shadow.object.children.length, 3);
    assert.ok(
      shadow.object.children.find(
        (c) => c.type === 'Mesh' && Math.abs(c.position.y - expectedY) < 1e-6,
      ),
      label,
    );
    shadow.dispose();
  }

  // 2. Transformed bounds (translation + rotation + scale), same-footprint reuse, resize & dispose.
  {
    const parent = makeModel(1, 2, 1);
    parent.position.set(3, 0.5, -2);
    parent.rotation.y = Math.PI / 4;
    parent.scale.set(2, 1.5, 2);
    parent.updateMatrixWorld(true);
    const transformed = computeRenderedSceneBounds(parent);
    const shadow = createGroundContactShadow(transformed, { studioStage: true });
    const receiver = shadow.object.children.find((c) => c.receiveShadow);
    assert.ok(receiver, 'expected shadow receiver mesh');
    near(receiver.position.x, 3, 1e-3);
    near(receiver.position.z, -2, 1e-3);
    near(receiver.position.y, transformed.min.y - 0.003, 1e-5);
    const initialRadius = shadow.object.children[0].geometry.parameters.radius;
    const tracker = trackObjectDisposal(shadow.object);
    const size = transformed.getSize(new THREE.Vector3());

    // Same-footprint translation keeps geometries; resizing disposes old geometries only.
    shadow.update(makeBounds(0.02, 2.0, size.x / 2, size.z / 2, -4, 5));
    assert.deepEqual(tracker.counts, { geoms: 0, mats: 0, texs: 0 });
    near(receiver.position.x, -4, 1e-3);
    near(receiver.position.y, -0.002);

    shadow.update(makeBounds(0, 4, 4, 3, 1, 2));
    assert.deepEqual(tracker.counts, { geoms: 3, mats: 0, texs: 0 });
    assert.ok(shadow.object.children[0].geometry.parameters.radius > initialRadius);
    trackObjectDisposal(shadow.object, tracker);
    shadow.dispose();
    assert.deepEqual(tracker.counts, { geoms: 6, mats: 3, texs: 2 });
    disposeMesh(parent);
  }

  // 3. Landing `createStudioStage` repeated swaps, backdrop toggle, domain switches & final dispose.
  {
    const scene = new THREE.Scene();
    const stage = createStudioStage(scene, new THREE.WebGLRenderer(), { dataset: {} });
    const camera = new THREE.PerspectiveCamera(34, 4 / 3, 0.05, 500);
    const shadowObj = () => scene.getObjectByName('ashfoxGroundContactShadow');
    const attach = (root, domain = 'model', bounds, world) =>
      stage.attachModel(root, domain, camera, bounds, defaultLook, world);
    const noop = () => {};

    const modelA = makeModel(1, 2, 1);
    attach(modelA);
    assert.equal(scene.getObjectByName('ashfoxStudioGround'), undefined);
    const shadowA = shadowObj();
    assert.ok(shadowA && shadowA.children.length === 3 && shadowA.visible);
    const tracker = trackObjectDisposal(shadowA);
    const radiusA = shadowA.children[0].geometry.parameters.radius;

    // Same-backdrop swap hides on dispose, then reuses group while resizing geometries only.
    stage.disposeModel(modelA);
    assert.equal(shadowA.visible, false);
    const modelB = makeModel(4, 2, 3, 2, 0.5, -1);
    modelB.rotation.y = Math.PI / 6;
    attach(modelB);
    assert.equal(shadowObj(), shadowA);
    assert.equal(shadowA.visible, true);
    assert.ok(shadowA.children[0].geometry.parameters.radius > radiusA);
    assert.deepEqual(tracker.counts, { geoms: 3, mats: 0, texs: 0 });
    trackObjectDisposal(shadowA, tracker);

    // Backdrop sky -> neutral disposes studioStage floor and mounts 2-layer neutral shadow.
    stage.setBackdrop('light');
    assert.deepEqual(tracker.counts, { geoms: 6, mats: 3, texs: 2 });
    const shadowLight = shadowObj();
    assert.ok(shadowLight && shadowLight !== shadowA && shadowLight.children.length === 2);
    trackObjectDisposal(shadowLight, tracker);
    stage.disposeModel(modelB);

    // Non-studio domains (vfx, world) drop ground shadow cleanly.
    const fakeWorld = {
      attachAtmosphere: noop,
      update: noop,
      render: () => true,
      atmosphere: { isActive: () => false, rebake: noop },
    };
    for (const [domain, bounds, world] of [
      ['vfx', undefined, undefined],
      ['world', makeBounds(0, 2, 2, 2), fakeWorld],
    ]) {
      const root = makeModel(1, 1, 1);
      attach(root, domain, bounds, world);
      assert.equal(shadowObj(), undefined);
      assert.deepEqual(tracker.counts, { geoms: 8, mats: 5, texs: 3 });
      stage.disposeModel(root);
      if (world) disposeMesh(root);
    }

    const modelC = makeModel(2, 2, 2);
    stage.setBackdrop('obsidian');
    attach(modelC);
    const shadowC = shadowObj();
    assert.ok(shadowC && shadowC.children.length === 3);
    trackObjectDisposal(shadowC, tracker);
    stage.disposeModel(modelC);
    stage.dispose();
    assert.equal(scene.children.length, 0);
    assert.deepEqual(tracker.counts, { geoms: 11, mats: 8, texs: 5 });
  }
};
