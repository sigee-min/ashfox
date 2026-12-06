import assert from 'node:assert/strict';

/** Verifies studio ground-contact disc locks at y = -0.002 when rest feet sit near y = 0. */
export const runGroundContactShadowTests = (THREE, createGroundContactShadow) => {
  const prevWindow = globalThis.window;
  const noop = () => {};
  globalThis.window = {
    document: {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          createRadialGradient: () => ({ addColorStop: noop }),
          fillStyle: '',
          fillRect: noop,
        }),
      }),
    },
  };
  try {
    const makeBounds = (minY, maxY) =>
      new THREE.Box3(new THREE.Vector3(-1, minY, -1), new THREE.Vector3(1, maxY, 1));
    const groundedShadow = createGroundContactShadow(makeBounds(-0.04, 2.0), { studioStage: true });
    const groundedMesh = groundedShadow.object.children.find(
      (child) => child.type === 'Mesh' && Math.abs(child.position.y + 0.002) < 1e-6,
    );
    assert.ok(groundedMesh, 'expected grounded contact shadow disc locked at y = -0.002');
    groundedShadow.dispose();

    const floatingShadow = createGroundContactShadow(makeBounds(1.25, 3.0), { studioStage: true });
    const floatingMesh = floatingShadow.object.children.find(
      (child) => child.type === 'Mesh' && Math.abs(child.position.y - 1.247) < 1e-6,
    );
    assert.ok(floatingMesh, 'expected elevated prop shadow disc anchored at bounds.min.y - 0.003');
    floatingShadow.dispose();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
};
