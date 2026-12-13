import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import '../../../../packages/library/sdk/three/adapters/v185';
import { createWorldPointShadows } from '../../../../packages/library/sdk/three/core/worldPointShadows';
import { markPointCasterDynamic } from '../../../../packages/library/sdk/three/core/shadowCasters';
import { createPointShadowRenderer } from '../../../../packages/library/sdk/three/adapters/v185/pointShadowFace';
import { mockRenderer, renderShadowDraws } from '../support/csmrenderer';

function assertGlobalPerFrameBudgetCap(): void {
  for (const spec of Object.values(LOOK_QUALITY_TIERS)) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const { renderer, depthBlits } = mockRenderer(scene);
    const controller = createWorldPointShadows(spec.pointShadowFacesPerFrame);
    const mover = new THREE.Mesh(new THREE.BoxGeometry(8, 8, 8), new THREE.MeshStandardMaterial());
    mover.castShadow = true;
    markPointCasterDynamic(mover);
    scene.add(mover);
    const lamps = [0, 1, 2].map((i) => {
      const lamp = new THREE.PointLight(0xffffff, 10, 12);
      lamp.position.set(i * 0.5, 0, 0);
      lamp.shadow.mapSize.set(256, 256);
      scene.add(lamp);
      controller.select(lamp, true);
      return lamp;
    });
    controller.attach(scene);
    try {
      for (let frame = 0; frame < 10; frame++) {
        controller.advance();
        mover.position.x = (frame % 2) * 0.25;
        depthBlits.length = 0;
        renderShadowDraws(renderer, scene, camera);
        assert.ok(
          depthBlits.length <= spec.pointShadowFacesPerFrame,
          `submitted ${depthBlits.length} > budget ${spec.pointShadowFacesPerFrame}`,
        );
      }
      // Partial failure mid-frame must not allow re-entry to exceed the global budget.
      if (spec.pointShadowFacesPerFrame >= 2) {
        controller.advance();
        mover.position.x += 0.3;
        depthBlits.length = 0;
        let seen = 0;
        const origRender = renderer.render.bind(renderer);
        renderer.render = (s, c) => {
          if (++seen === 2) throw new Error('injected mid-frame failure');
          origRender(s, c);
        };
        assert.throws(() => controller.renderShadows(renderer, scene, camera), /mid-frame failure/);
        renderer.render = origRender;
        controller.renderShadows(renderer, scene, camera);
        assert.ok(depthBlits.length <= spec.pointShadowFacesPerFrame);
      }
    } finally {
      controller.dispose();
      for (const lamp of lamps) lamp.dispose();
      mover.geometry.dispose();
      mover.material.dispose();
    }
  }
}
assertGlobalPerFrameBudgetCap();

function assertStaticDynamicFaceSplit(): void {
  const budget = LOOK_QUALITY_TIERS.high.pointShadowFacesPerFrame;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const { renderer, targets, cubeClears, depthBlits, pointDrawLog } = mockRenderer(scene);
  const controller = createWorldPointShadows(budget);
  controller.attach(scene);
  const lamp = new THREE.PointLight(0xffffff, 10, 10);
  lamp.shadow.mapSize.set(256, 256);
  scene.add(lamp);
  const makeBox = (x: number, y: number, z: number, dynamic = false) => {
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(0.6, 0.6, 0.6),
      new THREE.MeshStandardMaterial(),
    );
    m.position.set(x, y, z);
    m.castShadow = true;
    if (dynamic) markPointCasterDynamic(m);
    scene.add(m);
    return m;
  };
  const wallA = makeBox(3, 0, 0);
  const wallB = makeBox(4, 0.5, 0);
  const propLod = makeBox(3.5, -0.5, 0);
  const mover = makeBox(2.2, 0, 0.2, true);
  const step = () => {
    controller.advance();
    renderShadowDraws(renderer, scene, camera);
  };
  try {
    controller.select(lamp, true);
    step();
    step();
    const composite = lamp.shadow.map as THREE.WebGLCubeRenderTarget;
    assert.ok(composite);
    // Moving dynamic caster: ONE depth-copy blit and ONLY mover draws (zero static re-renders).
    for (let i = 1; i <= 4; i++) {
      cubeClears.length = 0;
      depthBlits.length = 0;
      pointDrawLog.length = 0;
      mover.position.y = i * 0.15;
      step();
      assert.deepEqual(cubeClears, [], 'no static clear on dynamic motion');
      assert.equal(depthBlits.length, 1, 'exactly one depth-copy blit for dirty face');
      assert.equal(depthBlits[0]!.face, 0);
      assert.equal(depthBlits[0]!.dst, composite);
      assert.notEqual(depthBlits[0]!.src, composite);
      assert.deepEqual(
        pointDrawLog.map((d) => d.mesh),
        [mover],
        'only dynamic caster drawn after blit',
      );
      assert.equal(pointDrawLog[0]!.target, composite);
    }
    // Static LOD visibility toggle dirties static face 0 and re-renders static casters.
    cubeClears.length = 0;
    depthBlits.length = 0;
    pointDrawLog.length = 0;
    propLod.visible = false;
    step();
    assert.deepEqual(
      cubeClears.map((c) => c.face),
      [0],
    );
    assert.equal(depthBlits.length, 1);
    assert.deepEqual(
      pointDrawLog.filter((d) => d.target !== composite).map((d) => d.mesh),
      [wallA, wallB],
    );
    assert.deepEqual(
      pointDrawLog.filter((d) => d.target === composite).map((d) => d.mesh),
      [mover],
    );
  } finally {
    controller.dispose();
    for (const m of [wallA, wallB, propLod, mover]) {
      m.geometry.dispose();
      m.material.dispose();
    }
    lamp.dispose();
  }
  assert.equal(targets.size, 0, 'both static and composite cubes disposed');
}
assertStaticDynamicFaceSplit();

function createDepthRasterizer(
  renderer: THREE.WebGLRenderer,
  size: number,
  getFace: (target: THREE.WebGLCubeRenderTarget, face: number) => Float64Array,
): THREE.WebGLRenderer['render'] {
  const quant24 = (z: number) => Math.round(Math.max(0, Math.min(1, z)) * 16777215) / 16777215;
  const p = new THREE.Vector3();
  const box = new THREE.Box3();
  const mvp = new THREE.Matrix4();
  return (pass: THREE.Object3D, cam: THREE.Camera) => {
    const rt = renderer.getRenderTarget();
    if (!(rt instanceof THREE.WebGLCubeRenderTarget)) return;
    const zbuf = getFace(rt, renderer.getActiveCubeFace());
    mvp.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    pass.traverseVisible((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.geometry.computeBoundingBox();
      box.copy(obj.geometry.boundingBox!).applyMatrix4(obj.matrixWorld);
      let minX = Infinity,
        maxX = -Infinity,
        minY = Infinity,
        maxY = -Infinity,
        minZ = Infinity;
      for (let i = 0; i < 8; i++) {
        p.set(
          i & 1 ? box.max.x : box.min.x,
          i & 2 ? box.max.y : box.min.y,
          i & 4 ? box.max.z : box.min.z,
        ).applyMatrix4(mvp);
        minX = Math.min(minX, (p.x * 0.5 + 0.5) * size);
        maxX = Math.max(maxX, (p.x * 0.5 + 0.5) * size);
        minY = Math.min(minY, (p.y * 0.5 + 0.5) * size);
        maxY = Math.max(maxY, (p.y * 0.5 + 0.5) * size);
        minZ = Math.min(minZ, quant24(p.z * 0.5 + 0.5));
      }
      const x0 = Math.max(0, Math.floor(minX));
      const x1 = Math.min(size - 1, Math.ceil(maxX));
      const y0 = Math.max(0, Math.floor(minY));
      const y1 = Math.min(size - 1, Math.ceil(maxY));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const idx = y * size + x;
          if (minZ <= zbuf[idx]!) zbuf[idx] = minZ;
        }
      }
    });
  };
}

function createDepthSim(size: number) {
  const buffers = new WeakMap<THREE.WebGLCubeRenderTarget, Float64Array[]>();
  const getFace = (rt: THREE.WebGLCubeRenderTarget, face: number): Float64Array => {
    let faces = buffers.get(rt);
    if (!faces) {
      faces = Array.from({ length: 6 }, () => new Float64Array(size * size).fill(1));
      buffers.set(rt, faces);
    }
    return faces[face]!;
  };
  const scene = new THREE.Scene();
  const { renderer, cubeClears } = mockRenderer(scene);
  const origClear = renderer.clear.bind(renderer);
  renderer.clear = (color = true, depth = true) => {
    origClear(color, depth);
    const rt = renderer.getRenderTarget();
    if (!color && depth && rt instanceof THREE.WebGLCubeRenderTarget) {
      getFace(rt, renderer.getActiveCubeFace()).fill(1);
    }
  };
  const origCtx = renderer.getContext();
  let rFbo: { target?: THREE.WebGLCubeRenderTarget; face?: number } | null = null;
  let dFbo: { target?: THREE.WebGLCubeRenderTarget; face?: number } | null = null;
  renderer.getContext = (() => ({
    ...origCtx,
    getParameter: (p: number) => (p === 0x8caa ? rFbo : p === 0x8ca6 ? dFbo : null),
    bindFramebuffer: (b: number, f: typeof rFbo) => {
      if (b === 0x8ca8) rFbo = f;
      if (b === 0x8ca9) dFbo = f;
    },
    blitFramebuffer: (...args: number[]) => {
      if (args[8]! & 0x0100 && rFbo?.target && dFbo?.target && rFbo.face !== undefined) {
        getFace(dFbo.target, dFbo.face!).set(getFace(rFbo.target, rFbo.face));
      }
    },
  })) as unknown as THREE.WebGLRenderer['getContext'];
  renderer.render = createDepthRasterizer(renderer, size, getFace);
  return { renderer, getFace, cubeClears };
}

function assertStaticDynamicCompositionParity(): void {
  const size = 32;
  const sim = createDepthSim(size);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const lamp = new THREE.PointLight(0xffffff, 10, 10);
  lamp.shadow.mapSize.set(size, size);
  scene.add(lamp);
  const wallNear = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 1.4, 1.4),
    new THREE.MeshStandardMaterial(),
  );
  wallNear.position.set(3.5, 0, -0.4);
  wallNear.castShadow = true;
  const wallFar = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 2.0, 2.0),
    new THREE.MeshStandardMaterial(),
  );
  wallFar.position.set(6.0, 0, 0.4);
  wallFar.castShadow = true;
  const mover = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 1.0, 1.0),
    new THREE.MeshStandardMaterial(),
  );
  mover.position.set(2.0, 0, 0);
  mover.castShadow = true;
  markPointCasterDynamic(mover);
  scene.add(wallNear, wallFar, mover);
  const controller = createWorldPointShadows(6);
  controller.attach(scene);
  controller.select(lamp, true);
  const refRenderer = createPointShadowRenderer();
  const refLamp = new THREE.PointLight(0xffffff, 10, 10);
  refLamp.shadow.mapSize.set(size, size);
  scene.add(refLamp);
  try {
    refRenderer.prepareCube(sim.renderer, refLamp);
    for (const [x, y, z] of [
      [2.0, 0, 0], // in front of both walls
      [4.8, 0, -0.2], // behind wallNear, in front of wallFar
      [-4.0, 0, 0], // moved completely out of +X face
    ] as const) {
      mover.position.set(x, y, z);
      scene.updateMatrixWorld(true);
      controller.advance();
      controller.renderShadows(sim.renderer, scene, camera);
      const allFaceCasters = x > 0 ? [wallNear, wallFar, mover] : [wallNear, wallFar];
      refRenderer.renderDynamicFace(sim.renderer, refLamp, 0, allFaceCasters, camera, true);
      const composed = sim.getFace(lamp.shadow.map as THREE.WebGLCubeRenderTarget, 0);
      const full = sim.getFace(refLamp.shadow.map as THREE.WebGLCubeRenderTarget, 0);
      let maxDiff = 0;
      for (let i = 0; i < composed.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(composed[i]! - full[i]!));
      }
      assert.ok(maxDiff <= 1e-6, `depth parity mismatch ${maxDiff} at mover (${x},${y},${z})`);
    }
  } finally {
    controller.dispose();
    refRenderer.releaseCube(refLamp);
    refRenderer.dispose();
    for (const m of [wallNear, wallFar, mover]) {
      m.geometry.dispose();
      m.material.dispose();
    }
    lamp.dispose();
    refLamp.dispose();
  }
}
assertStaticDynamicCompositionParity();

function assertExplicitDynamicPromotion(): void {
  const size = 32;
  const { renderer, getFace, cubeClears } = createDepthSim(size);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const lamp = new THREE.PointLight(0xffffff, 10, 10);
  lamp.shadow.mapSize.set(size, size);
  const referenceLamp = lamp.clone();
  const caster = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  caster.position.x = 3;
  caster.castShadow = true;
  scene.add(lamp, referenceLamp, caster);
  const controller = createWorldPointShadows(6);
  const reference = createWorldPointShadows(6);
  const step = () => {
    controller.advance();
    controller.renderShadows(renderer, scene, camera);
  };
  const hasDepth = (cube: THREE.WebGLCubeRenderTarget) => getFace(cube, 0).some((z) => z < 1);
  const assertFreshBake = (composite: THREE.WebGLCubeRenderTarget) => {
    reference.select(referenceLamp, true);
    reference.advance();
    reference.renderShadows(renderer, scene, camera);
    const fresh = referenceLamp.shadow.map as THREE.WebGLCubeRenderTarget;
    for (let face = 0; face < 6; face++) {
      assert.deepEqual(getFace(composite, face), getFace(fresh, face), `cube face ${face}`);
    }
    reference.select(referenceLamp, false);
  };
  try {
    controller.select(lamp, true);
    step();
    const composite = lamp.shadow.map as THREE.WebGLCubeRenderTarget;
    const staticCube = cubeClears.find(({ target }) => target !== composite)?.target;
    assert.ok(staticCube);
    assert.ok(hasDepth(staticCube), 'original static footprint');
    cubeClears.length = 0;
    step();
    assert.deepEqual(cubeClears, [], 'static cube is clean before marking');
    markPointCasterDynamic(caster);
    step();
    assert.equal(hasDepth(staticCube), false, 'static footprint was erased');
    assertFreshBake(composite);

    caster.position.x = -3;
    step();
    assert.equal(hasDepth(composite), false, 'original face stays empty');
    assertFreshBake(composite);

    scene.remove(caster);
    step();
    assertFreshBake(composite);
  } finally {
    controller.dispose();
    reference.dispose();
    caster.geometry.dispose();
    caster.material.dispose();
    lamp.dispose();
    referenceLamp.dispose();
  }
}
assertExplicitDynamicPromotion();

function assertMaterialGroupInvalidation(): void {
  const budget = LOOK_QUALITY_TIERS.high.pointShadowFacesPerFrame;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const { renderer, cubeClears, depthBlits, pointDrawLog } = mockRenderer(scene);
  const observedVisibility: boolean[][] = [];
  const origRender = renderer.render.bind(renderer);
  renderer.render = (pass: THREE.Object3D, cam: THREE.Camera) => {
    pass.traverseVisible((obj) => {
      if (obj instanceof THREE.Mesh && Array.isArray(obj.material)) {
        observedVisibility.push(obj.material.map((m) => m.visible));
      }
    });
    origRender(pass, cam);
  };
  const controller = createWorldPointShadows(budget);
  controller.attach(scene);
  const lamp = new THREE.PointLight(0xffffff, 10, 10);
  lamp.shadow.mapSize.set(256, 256);
  scene.add(lamp);
  const geometry = new THREE.BoxGeometry(0.8, 0.8, 0.8);
  for (let i = 0; i < geometry.groups.length; i++) {
    geometry.groups[i]!.materialIndex = i < 3 ? 0 : 1;
  }
  const groupA = new THREE.MeshStandardMaterial({ name: 'opaque_group_a' });
  const groupB = new THREE.MeshStandardMaterial({ name: 'opaque_group_b' });
  const multiMesh = new THREE.Mesh(geometry, [groupA, groupB]);
  multiMesh.position.set(3, 0, 0);
  multiMesh.castShadow = true;
  scene.add(multiMesh);
  const mover = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.4, 0.4),
    new THREE.MeshStandardMaterial(),
  );
  mover.position.set(2.2, 0, 0);
  mover.castShadow = true;
  markPointCasterDynamic(mover);
  scene.add(mover);
  const step = () => {
    controller.advance();
    renderShadowDraws(renderer, scene, camera);
  };
  try {
    controller.select(lamp, true);
    step();
    step();
    const composite = lamp.shadow.map as THREE.WebGLCubeRenderTarget;
    assert.ok(composite);
    // Cube is now clean: no clears, blits, or draws on an idle frame.
    cubeClears.length = 0;
    depthBlits.length = 0;
    pointDrawLog.length = 0;
    observedVisibility.length = 0;
    step();
    assert.equal(cubeClears.length, 0);
    assert.equal(depthBlits.length, 0);
    assert.equal(pointDrawLog.length, 0);
    // Hiding one material group while the other remains visible must dirty static face 0.
    groupB.visible = false;
    step();
    assert.deepEqual(
      cubeClears.map((c) => c.face),
      [0],
      'hiding one material group dirties static cube face 0',
    );
    assert.deepEqual(
      depthBlits.map((b) => b.face),
      [0],
    );
    assert.deepEqual(
      pointDrawLog.filter((d) => d.target !== composite).map((d) => d.mesh),
      [multiMesh],
      'multi-material mesh re-bakes into static cube',
    );
    assert.deepEqual(
      pointDrawLog.filter((d) => d.target === composite).map((d) => d.mesh),
      [mover],
      'material-only change must not promote static mesh to dynamic',
    );
    assert.deepEqual(
      observedVisibility,
      [[true, false]],
      'static depth draw binds hidden material for the hidden group',
    );
    // Subsequent clean frame stays clean; dynamic motion does not redraw the static mesh.
    cubeClears.length = 0;
    depthBlits.length = 0;
    pointDrawLog.length = 0;
    mover.position.y = 0.25;
    step();
    assert.equal(cubeClears.length, 0);
    assert.deepEqual(
      pointDrawLog.map((d) => d.mesh),
      [mover],
    );
    // Restoring groupB visibility dirties static face 0 again and restores both depth groups.
    cubeClears.length = 0;
    depthBlits.length = 0;
    pointDrawLog.length = 0;
    observedVisibility.length = 0;
    groupB.visible = true;
    step();
    assert.deepEqual(
      cubeClears.map((c) => c.face),
      [0],
    );
    assert.deepEqual(observedVisibility, [[true, true]]);
    // Other shadow-affecting material edits (e.g. alphaTest) also invalidate static face 0.
    cubeClears.length = 0;
    depthBlits.length = 0;
    groupA.alphaTest = 0.5;
    step();
    assert.deepEqual(
      cubeClears.map((c) => c.face),
      [0],
    );
  } finally {
    controller.dispose();
    geometry.dispose();
    groupA.dispose();
    groupB.dispose();
    mover.geometry.dispose();
    mover.material.dispose();
    lamp.dispose();
  }
}
assertMaterialGroupInvalidation();
