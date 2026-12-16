import assert from 'node:assert/strict';

/**
 * Verifies transformed bounds, contact placement, resizing, and resource disposal
 * on repeated model swaps across `createGroundContactShadow` and landing `createStudioStage`.
 */
export const runGroundContactShadowTests = (THREE, createGroundContactShadow, extra = {}) => {
  const { groundContactY, createStudioStage, computeRenderedSceneBounds } = extra;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const noop = () => {};
  const fakeDoc = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        createRadialGradient: () => ({ addColorStop: noop }),
        fillStyle: '',
        fillRect: noop,
      }),
    }),
  };
  globalThis.window = { document: fakeDoc };
  globalThis.document = fakeDoc;
  try {
    const makeBounds = (minY, maxY, halfX = 1, halfZ = 1, offsetX = 0, offsetZ = 0) =>
      new THREE.Box3(
        new THREE.Vector3(offsetX - halfX, minY, offsetZ - halfZ),
        new THREE.Vector3(offsetX + halfX, maxY, offsetZ + halfZ),
      );

    // 1. Contact placement: grounded (|min.y| <= 0.08 -> -0.002) vs elevated (min.y - 0.003).
    const groundedShadow = createGroundContactShadow(makeBounds(-0.04, 2.0), { studioStage: true });
    assert.equal(groundedShadow.object.name, 'ashfoxGroundContactShadow');
    assert.equal(groundedShadow.object.children.length, 3);
    const groundedMesh = groundedShadow.object.children.find(
      (child) => child.type === 'Mesh' && Math.abs(child.position.y + 0.002) < 1e-6,
    );
    assert.ok(groundedMesh, 'expected grounded contact shadow disc locked at y = -0.002');
    if (groundContactY) {
      assert.equal(groundContactY(makeBounds(-0.04, 2.0)), -0.002);
      assert.ok(Math.abs(groundContactY(makeBounds(1.25, 3.0)) - 1.247) < 1e-6);
    }
    groundedShadow.dispose();

    const floatingShadow = createGroundContactShadow(makeBounds(1.25, 3.0), { studioStage: true });
    const floatingMesh = floatingShadow.object.children.find(
      (child) => child.type === 'Mesh' && Math.abs(child.position.y - 1.247) < 1e-6,
    );
    assert.ok(floatingMesh, 'expected elevated prop shadow disc anchored at bounds.min.y - 0.003');
    floatingShadow.dispose();

    // 2. Transformed bounds (translation + scale + rotation) & resizing with geometry disposal
    //    and texture/material reuse.
    if (computeRenderedSceneBounds) {
      const parent = new THREE.Group();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshBasicMaterial());
      mesh.position.set(0, 1, 0);
      parent.add(mesh);
      parent.position.set(3, 0.5, -2);
      parent.rotation.y = Math.PI / 4;
      parent.scale.set(2, 1.5, 2);
      parent.updateMatrixWorld(true);
      const transformed = computeRenderedSceneBounds(parent);
      const shadow = createGroundContactShadow(transformed, { studioStage: true });
      const receiver = shadow.object.children.find((child) => child.receiveShadow);
      assert.ok(receiver, 'expected shadow receiver mesh');
      assert.ok(Math.abs(receiver.position.x - 3) < 1e-3);
      assert.ok(Math.abs(receiver.position.z + 2) < 1e-3);
      assert.ok(Math.abs(receiver.position.y - (transformed.min.y - 0.003)) < 1e-5);
      const initialRadius = shadow.object.children[0].geometry.parameters.radius;

      // Track geometry, material, and texture disposals across resize + same-footprint update + dispose.
      let geoDisposed = 0;
      let matDisposed = 0;
      let texDisposed = 0;
      const trackMesh = (m) => {
        const origGeo = m.geometry.dispose.bind(m.geometry);
        m.geometry.dispose = () => {
          geoDisposed += 1;
          origGeo();
        };
        const origMat = m.material.dispose.bind(m.material);
        m.material.dispose = () => {
          matDisposed += 1;
          origMat();
        };
        if (m.material.map) {
          const origTex = m.material.map.dispose.bind(m.material.map);
          m.material.map.dispose = () => {
            texDisposed += 1;
            origTex();
          };
        }
      };
      for (const child of shadow.object.children) trackMesh(child);

      // Same-footprint translation should NOT reallocate or dispose geometry.
      shadow.update(
        makeBounds(
          0.02,
          2.0,
          transformed.getSize(new THREE.Vector3()).x / 2,
          transformed.getSize(new THREE.Vector3()).z / 2,
          -4,
          5,
        ),
      );
      assert.equal(geoDisposed, 0, 'same-footprint update must keep existing geometries');
      assert.ok(Math.abs(receiver.position.x + 4) < 1e-3);
      assert.ok(Math.abs(receiver.position.y + 0.002) < 1e-6);

      // Resizing to a larger footprint disposes old geometries while keeping textures/materials alive.
      shadow.update(makeBounds(0, 4, 4, 3, 1, 2));
      assert.equal(geoDisposed, 3, 'resizing must dispose all 3 previous layer geometries');
      assert.equal(matDisposed, 0, 'resizing must reuse materials');
      assert.equal(texDisposed, 0, 'resizing must reuse radial canvas textures');
      assert.ok(
        shadow.object.children[0].geometry.parameters.radius > initialRadius,
        'resized studio stage disc radius must grow with footprint',
      );
      for (const child of shadow.object.children) {
        const origGeo = child.geometry.dispose.bind(child.geometry);
        child.geometry.dispose = () => {
          geoDisposed += 1;
          origGeo();
        };
      }
      shadow.dispose();
      assert.equal(geoDisposed, 6, 'dispose must release resized layer geometries');
      assert.equal(matDisposed, 3, 'dispose must release all layer materials');
      assert.equal(texDisposed, 2, 'dispose must release both radial contact canvas textures');
      mesh.geometry.dispose();
      mesh.material.dispose();
    }

    // 3. Landing `createStudioStage` repeated model swaps, backdrop changes, domain switches,
    //    and final disposal use `createGroundContactShadow` with zero leaked resources.
    if (createStudioStage) {
      const scene = new THREE.Scene();
      const renderer = { setClearColor: noop };
      const host = { dataset: {} };
      const stage = createStudioStage(scene, renderer, host);

      const disposals = { geo: 0, mat: 0, tex: 0 };
      const instrumentGroup = (grp) => {
        for (const child of grp.children) {
          if (!child.isMesh) continue;
          if (!child.geometry.__tracked) {
            child.geometry.__tracked = true;
            const d = child.geometry.dispose.bind(child.geometry);
            child.geometry.dispose = () => {
              disposals.geo += 1;
              d();
            };
          }
          if (!child.material.__tracked) {
            child.material.__tracked = true;
            const d = child.material.dispose.bind(child.material);
            child.material.dispose = () => {
              disposals.mat += 1;
              d();
            };
          }
          if (child.material.map && !child.material.map.__tracked) {
            child.material.map.__tracked = true;
            const d = child.material.map.dispose.bind(child.material.map);
            child.material.map.dispose = () => {
              disposals.tex += 1;
              d();
            };
          }
        }
      };

      const makeModel = (w, h, d, x = 0, y = 0, z = 0) => {
        const root = new THREE.Group();
        const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial());
        m.position.set(x, y + h / 2, z);
        root.add(m);
        root.updateMatrixWorld(true);
        return root;
      };

      const camera = new THREE.PerspectiveCamera(34, 4 / 3, 0.05, 500);
      const modelA = makeModel(1, 2, 1, 0, 0, 0);
      stage.attachModel(modelA, 'model', camera);
      assert.equal(
        scene.getObjectByName('ashfoxStudioGround'),
        undefined,
        'legacy ashfoxStudioGround must never be created',
      );
      const shadowA = scene.getObjectByName('ashfoxGroundContactShadow');
      assert.ok(shadowA, 'landing stage must mount canonical ashfoxGroundContactShadow');
      assert.equal(shadowA.children.length, 3, 'obsidian sky backdrop enables studioStage floor');
      assert.equal(shadowA.visible, true);
      instrumentGroup(shadowA);
      const radiusA = shadowA.children[0].geometry.parameters.radius;

      // Repeated swap 1: dispose model A -> attach larger transformed model B on same backdrop.
      stage.disposeModel(modelA);
      assert.equal(shadowA.visible, false, 'disposeModel hides ground shadow until next model');
      const modelB = makeModel(4, 2, 3, 2, 0.5, -1);
      modelB.rotation.y = Math.PI / 6;
      modelB.updateMatrixWorld(true);
      stage.attachModel(modelB, 'model', camera);
      const shadowB = scene.getObjectByName('ashfoxGroundContactShadow');
      assert.equal(shadowB, shadowA, 'same-backdrop model swap reuses ground shadow group');
      assert.equal(shadowB.visible, true);
      assert.equal(disposals.geo, 3, 'resizing on model swap disposes previous 3 geometries');
      assert.equal(disposals.mat, 0, 'same-backdrop model swap reuses materials');
      assert.equal(disposals.tex, 0, 'same-backdrop model swap reuses radial textures');
      assert.ok(shadowB.children[0].geometry.parameters.radius > radiusA);
      instrumentGroup(shadowB);

      // Repeated swap 2: switch backdrop obsidian (sky) -> light (neutral) replaces studioStage cleanly.
      stage.setBackdrop('light');
      assert.equal(disposals.geo, 6, 'backdrop stage switch disposes old geometries');
      assert.equal(disposals.mat, 3, 'backdrop stage switch disposes old materials');
      assert.equal(disposals.tex, 2, 'backdrop stage switch disposes old radial textures');
      const shadowLight = scene.getObjectByName('ashfoxGroundContactShadow');
      assert.ok(shadowLight && shadowLight !== shadowA);
      assert.equal(
        shadowLight.children.length,
        2,
        'neutral light backdrop omits dark studioStage floor',
      );
      instrumentGroup(shadowLight);

      // Repeated swap 3: switch to VFX domain removes and disposes ground shadow completely.
      stage.disposeModel(modelB);
      const vfxRoot = makeModel(1, 1, 1);
      stage.attachModel(vfxRoot, 'vfx', camera);
      assert.equal(scene.getObjectByName('ashfoxGroundContactShadow'), undefined);
      assert.equal(disposals.geo, 8);
      assert.equal(disposals.mat, 5);
      assert.equal(disposals.tex, 3);
      stage.disposeModel(vfxRoot);

      // Repeated swap 4: world domain keeps ground shadow absent, then model C remounts and stage.dispose cleans up.
      const fakeWorld = {
        attachAtmosphere: noop,
        update: noop,
        render: () => true,
        atmosphere: { isActive: () => false, rebake: noop },
      };
      const worldRoot = makeModel(4, 2, 4);
      stage.attachModel(worldRoot, 'world', camera, makeBounds(0, 2, 2, 2), undefined, fakeWorld);
      assert.equal(scene.getObjectByName('ashfoxGroundContactShadow'), undefined);
      stage.disposeModel(worldRoot);
      worldRoot.traverse((o) => {
        if (o.isMesh) {
          o.geometry.dispose();
          o.material.dispose();
        }
      });

      const modelC = makeModel(2, 2, 2);
      stage.setBackdrop('obsidian');
      stage.attachModel(modelC, 'model', camera);
      const shadowC = scene.getObjectByName('ashfoxGroundContactShadow');
      assert.ok(shadowC && shadowC.children.length === 3);
      instrumentGroup(shadowC);
      stage.disposeModel(modelC);
      stage.dispose();
      assert.equal(scene.children.length, 0, 'stage.dispose must leave zero children in scene');
      assert.equal(disposals.geo, 11);
      assert.equal(disposals.mat, 8);
      assert.equal(disposals.tex, 5);
    }
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
};
