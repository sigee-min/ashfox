import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import type { WorldAmbientEmitter } from '../../../../packages/library/sdk/spec/worldManifest';
import { createWorldParticlesController } from '../../../../packages/library/sdk/three/adapters/v185';
import { ALL_STD_PRESETS, cameraLookingAt, disposeWebGLRenderer } from '../support/worldparticles';

/** Minimal WebGL2 stub context for exercising Three.js r185 WebGLRenderer instanced draws and disposal. */
const createRecordingWebGL2Context = () => {
  let nextId = 1;
  const liveBuffers = new Set<number>();
  const liveVaos = new Set<number>();
  let totalBuffersCreated = 0;
  let totalBuffersDeleted = 0;
  let totalVaosCreated = 0;
  let totalVaosDeleted = 0;
  const instancedDrawCounts: number[] = [];

  const canvas = {
    width: 64,
    height: 64,
    style: {} as Record<string, string>,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: () => gl,
  };

  const params: Record<number, unknown> = {
    0x1f02: 'WebGL 2.0 (Stub)', // VERSION
    0x8b8c: 'WebGL GLSL ES 3.00', // SHADING_LANGUAGE_VERSION
    0x0d33: 4096, // MAX_TEXTURE_SIZE
    0x851c: 4096, // MAX_CUBE_MAP_TEXTURE_SIZE
    0x8872: 16, // MAX_TEXTURE_IMAGE_UNITS
    0x8b4c: 16, // MAX_VERTEX_TEXTURE_IMAGE_UNITS
    0x8b4d: 32, // MAX_COMBINED_TEXTURE_IMAGE_UNITS
    0x8869: 16, // MAX_VERTEX_ATTRIBS
    0x8dfb: 1024, // MAX_VERTEX_UNIFORM_VECTORS
    0x8dfc: 1024, // MAX_FRAGMENT_UNIFORM_VECTORS
    0x8dfd: 32, // MAX_VARYING_VECTORS
    0x8d57: 4, // MAX_SAMPLES
    0x84e8: 4096, // MAX_RENDERBUFFER_SIZE
    0x0d3a: new Int32Array([4096, 4096]), // MAX_VIEWPORT_DIMS
    0x8824: 8, // MAX_DRAW_BUFFERS
    0x8cdf: 8, // MAX_COLOR_ATTACHMENTS
    0x80e9: 1024, // MAX_ELEMENTS_VERTICES
    0x80e8: 1024, // MAX_ELEMENTS_INDICES
    0x8b4a: 1024, // MAX_VERTEX_UNIFORM_COMPONENTS
    0x8b49: 1024, // MAX_FRAGMENT_UNIFORM_COMPONENTS
    0x8a30: 16, // MAX_UNIFORM_BUFFER_BINDINGS
  };

  const base: Record<string, unknown> = {
    canvas,
    drawingBufferWidth: 64,
    drawingBufferHeight: 64,
    VERSION: 0x1f02,
    SHADING_LANGUAGE_VERSION: 0x8b8c,
    MAX_TEXTURE_SIZE: 0x0d33,
    MAX_CUBE_MAP_TEXTURE_SIZE: 0x851c,
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
    MAX_VERTEX_ATTRIBS: 0x8869,
    MAX_VERTEX_UNIFORM_VECTORS: 0x8dfb,
    MAX_FRAGMENT_UNIFORM_VECTORS: 0x8dfc,
    MAX_VARYING_VECTORS: 0x8dfd,
    MAX_SAMPLES: 0x8d57,
    MAX_RENDERBUFFER_SIZE: 0x84e8,
    MAX_VIEWPORT_DIMS: 0x0d3a,
    MAX_DRAW_BUFFERS: 0x8824,
    MAX_COLOR_ATTACHMENTS: 0x8cdf,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ACTIVE_UNIFORMS: 0x8b86,
    ACTIVE_ATTRIBUTES: 0x8b89,
    HIGH_FLOAT: 0x8df2,
    MEDIUM_FLOAT: 0x8df1,
    LOW_FLOAT: 0x8df0,
    HIGH_INT: 0x8df5,
    MEDIUM_INT: 0x8df4,
    LOW_INT: 0x8df3,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    FLOAT: 0x1406,
    FLOAT_VEC2: 0x8b50,
    FLOAT_VEC3: 0x8b51,
    FLOAT_VEC4: 0x8b52,
    INT: 0x1404,
    SAMPLER_2D: 0x8b5e,
    FLOAT_MAT4: 0x8b5c,
    getContextAttributes: () => ({
      alpha: true,
      depth: true,
      stencil: false,
      antialias: false,
    }),
    getExtension: (name: string) => (name === 'EXT_color_buffer_float' ? {} : null),
    getSupportedExtensions: () => ['EXT_color_buffer_float'],
    getParameter: (p: number) => params[p] ?? 0,
    getShaderPrecisionFormat: () => ({
      rangeMin: 127,
      rangeMax: 127,
      precision: 23,
    }),
    createShader: () => ({ id: nextId++ }),
    createProgram: () => ({ id: nextId++ }),
    createTexture: () => ({ id: nextId++ }),
    createFramebuffer: () => ({ id: nextId++ }),
    createRenderbuffer: () => ({ id: nextId++ }),
    createBuffer: () => {
      const id = nextId++;
      liveBuffers.add(id);
      totalBuffersCreated += 1;
      return { id };
    },
    deleteBuffer: (buf: { id: number } | null) => {
      if (buf && liveBuffers.delete(buf.id)) totalBuffersDeleted += 1;
    },
    createVertexArray: () => {
      const id = nextId++;
      liveVaos.add(id);
      totalVaosCreated += 1;
      return { id };
    },
    deleteVertexArray: (vao: { id: number } | null) => {
      if (vao && liveVaos.delete(vao.id)) totalVaosDeleted += 1;
    },
    getShaderParameter: () => true,
    getProgramParameter: (_prog: unknown, p: number) => {
      if (p === 0x8b82) return true; // LINK_STATUS
      if (p === 0x8b89) return 2; // ACTIVE_ATTRIBUTES (position + aInstanceMeta)
      return 0;
    },
    getActiveAttrib: (_prog: unknown, index: number) =>
      index === 0
        ? { name: 'position', size: 1, type: 0x8b51 }
        : { name: 'aInstanceMeta', size: 1, type: 0x8b50 },
    getAttribLocation: (_prog: unknown, name: string) =>
      name === 'position' ? 0 : name === 'aInstanceMeta' ? 1 : -1,
    getActiveUniform: () => null,
    getUniformLocation: () => ({ id: nextId++ }),
    getShaderInfoLog: () => '',
    getProgramInfoLog: () => '',
    getError: () => 0,
    checkFramebufferStatus: () => 0x8cd5,
    drawElementsInstanced: (
      _mode: number,
      _count: number,
      _type: number,
      _offset: number,
      instanceCount: number,
    ) => {
      instancedDrawCounts.push(instanceCount);
    },
    drawArraysInstanced: (_mode: number, _first: number, _count: number, instanceCount: number) => {
      instancedDrawCounts.push(instanceCount);
    },
  };

  const gl = new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (typeof prop === 'string' && prop === prop.toUpperCase()) return 0;
      return () => {};
    },
  }) as unknown as WebGL2RenderingContext;

  return {
    gl,
    canvas,
    instancedDrawCounts,
    stats: () => ({
      liveBuffers: liveBuffers.size,
      liveVaos: liveVaos.size,
      totalBuffersCreated,
      totalBuffersDeleted,
      totalVaosCreated,
      totalVaosDeleted,
    }),
  };
};

// 4. Finding 1: Render-before-upgrade, render-after-upgrade, dispose regression measuring actual
// WebGLRenderer instanced draws and GPU buffer/VAO release (no 4K clamp or leaked buffers).
const testQualityUpgradeWebGLRenderAndDispose = (): void => {
  const ctx = createRecordingWebGL2Context();
  const renderer = new THREE.WebGLRenderer({
    canvas: ctx.canvas as unknown as HTMLCanvasElement,
    context: ctx.gl,
  });
  const scene = new THREE.Scene();
  const cam = cameraLookingAt([0, 4, 24], [0, 4, 0]);
  // 200 ember emitters * 54 particles = 10,800 particles in one bucket (> 4096 mobile cap).
  const emitters: WorldAmbientEmitter[] = Array.from({ length: 200 }, (_, i) => ({
    preset: 'ember',
    shape: 'point',
    position: [((i % 20) - 10) * 0.5, 4, (Math.floor(i / 20) - 5) * 0.5],
    rateScale: 5,
    seed: `upgrade_${i}`,
    stageMask: 15,
  }));
  const ctrl = createWorldParticlesController(scene, emitters, {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });

  // Render at mobile: must draw 4096 instances.
  ctrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, cam);
  renderer.render(scene, cam);
  assert.equal(ctx.instancedDrawCounts.length, 1);
  assert.equal(
    ctx.instancedDrawCounts[0],
    LOOK_QUALITY_TIERS.mobile.ambientParticlesMax,
    'mobile WebGL draw uses 4096 instances',
  );
  const beforeUpgradeStats = ctx.stats();
  assert.ok(beforeUpgradeStats.liveBuffers > 0 && beforeUpgradeStats.liveVaos > 0);

  // Upgrade to ultra: old geometry disposed (buffers + VAO released), new draw exceeds 4096.
  ctrl.setQuality('ultra');
  const afterUpgradeDisposeStats = ctx.stats();
  assert.ok(
    afterUpgradeDisposeStats.totalBuffersDeleted >= beforeUpgradeStats.liveBuffers,
    'old geometry GPU buffers released on quality upgrade',
  );
  assert.ok(
    afterUpgradeDisposeStats.totalVaosDeleted >= beforeUpgradeStats.liveVaos,
    'old VAO binding state released on quality upgrade',
  );

  ctrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, cam);
  renderer.render(scene, cam);
  assert.equal(ctx.instancedDrawCounts.length, 2);
  assert.equal(
    ctx.instancedDrawCounts[1],
    10800,
    'ultra WebGL draw actually draws all 10,800 instances without 4K VAO clamp',
  );

  // Dispose controller and renderer: zero leaked GPU buffers or VAOs.
  ctrl.dispose();
  const afterDisposeStats = ctx.stats();
  assert.equal(afterDisposeStats.liveBuffers, 0, 'all particle GPU buffers deleted on dispose');
  assert.equal(afterDisposeStats.liveVaos, 0, 'all particle VAOs deleted on dispose');
  disposeWebGLRenderer(renderer);
};

// 5. Priority budgeting: prop emitters keep full allocation before area volumes are scaled down.
const testPriorityPropBeforeArea = (): void => {
  const emitters: WorldAmbientEmitter[] = [
    ...Array.from({ length: 80 }, (_, i): WorldAmbientEmitter => ({
      preset: 'leaf_fall',
      shape: 'box',
      min: [-12, 0, -12],
      max: [12, 8, 12],
      rateScale: 4,
      seed: `vol_${i}`,
      stageMask: 15,
    })),
    ...Array.from({ length: 10 }, (_, i): WorldAmbientEmitter => ({
      preset: 'ember',
      shape: 'point',
      position: [i, 1, 0],
      rateScale: 3,
      seed: `prop_${i}`,
      stageMask: 15,
    })),
  ];
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, emitters, {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
  ctrl.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: 0 });
  const emberMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_voxel_cube_additive',
  ) as THREE.Mesh;
  const leafMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_cross_card_alpha',
  ) as THREE.Mesh;
  const emberCount = (emberMesh.geometry as THREE.InstancedBufferGeometry).instanceCount;
  const leafCount = (leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount;
  assert.equal(emberCount, 320, 'prop emitters keep 100% of their requested budget');
  assert.equal(
    emberCount + leafCount,
    LOOK_QUALITY_TIERS.mobile.ambientParticlesMax,
    'area volumes fill only the remaining mobile budget',
  );
  ctrl.dispose();
};

// 6. Frustum culling, distance culling, Finding 2 (elevated/advected plume bounds),
// and Finding 3 (un-primed camera pose, camera rig, and translated root space).
const testFrustumDistancePlumeAndCoordSpace = (): void => {
  const chimney: WorldAmbientEmitter = {
    preset: 'chimney_smoke',
    shape: 'point',
    position: [0, 0, -20],
    rateScale: 1,
    seed: 'chimney_cull',
    radius: 0.4,
    stageMask: 15,
  };
  const forest: WorldAmbientEmitter = {
    preset: 'leaf_fall',
    shape: 'box',
    min: [-30, 0, -30],
    max: [30, 10, 30],
    rateScale: 1,
    seed: 'forest_box',
    stageMask: 15,
  };
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, [chimney, forest], {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
  const lookingAt = cameraLookingAt([0, 4, 0], [0, 4, -20]);
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, undefined, lookingAt);
  assert.ok(ctrl.getStats().visibleParticles > 0 && ctrl.getStats().visibleEmitters === 2);

  const lookingAway = cameraLookingAt([0, 4, 200], [0, 4, 260]);
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, undefined, lookingAway);
  assert.equal(ctrl.getStats().visibleParticles, 0, 'far behind-camera emitters are culled');
  assert.equal(ctrl.getStats().drawCalls, 0);
  ctrl.dispose();

  // Single point emitter distance scaling across mobile ambientDistanceM (48 m).
  const ptRoot = new THREE.Group();
  const ptCtrl = createWorldParticlesController(ptRoot, [chimney], {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: -20 });
  const nearCount = ptCtrl.getStats().visibleParticles;
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: -20 + 38 });
  const midCount = ptCtrl.getStats().visibleParticles;
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: -20 + 52 });
  const farCount = ptCtrl.getStats().visibleParticles;
  assert.ok(
    nearCount > midCount && midCount > 0 && farCount === 0,
    `rate scales with distance (${nearCount} > ${midCount} > ${farCount})`,
  );

  // Finding 2a: Camera looking ONLY at the elevated upper chimney plume (~14 m above origin),
  // with chimney origin (0, 0, -20) completely below the frustum.
  const upperPlumeCam = cameraLookingAt([0, 14, 0], [0, 16, -20], 30);
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, upperPlumeCam);
  assert.ok(
    ptCtrl.getStats().visibleParticles > 0,
    'elevated smoke plume remains visible when chimney origin is below frustum',
  );

  // Finding 2b: Strong +X wind advects smoke downwind; camera sees ONLY downwind plume at x = +16.
  const downwindCam = cameraLookingAt([16, 10, 0], [16, 10, -20], 25);
  ptCtrl.update(10, 'noon', { x: 6, z: 0 }, undefined, downwindCam);
  assert.ok(
    ptCtrl.getStats().visibleParticles > 0,
    'wind-advected downwind plume remains visible when origin is outside frustum',
  );

  // Looking upwind (opposite side of wind) still culls the emitter.
  const upwindCam = cameraLookingAt([-18, 10, 0], [-18, 10, -20], 25);
  ptCtrl.update(0.016, 'noon', { x: 6, z: 0 }, undefined, upwindCam);
  assert.equal(ptCtrl.getStats().visibleParticles, 0, 'upwind empty sky culls the emitter');

  // Finding 3a: Changing camera pose WITHOUT manually calling updateMatrixWorld().
  const unprimedCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.25, 400);
  unprimedCam.position.set(0, 4, 0);
  unprimedCam.lookAt(0, 4, 100); // Initially facing away (+Z)
  unprimedCam.updateMatrixWorld(true);
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, unprimedCam);
  assert.equal(ptCtrl.getStats().visibleParticles, 0, 'facing away culls emitter');
  // Turn toward emitter WITHOUT calling updateMatrixWorld():
  unprimedCam.lookAt(0, 4, -20);
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, unprimedCam);
  assert.ok(
    ptCtrl.getStats().visibleParticles > 0,
    'un-primed camera turn toward emitter immediately un-culls it',
  );

  // Finding 3b: Camera mounted on a parent rig (local position is (0,0,0), world position on rig).
  const rig = new THREE.Group();
  const rigCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.25, 400);
  rig.add(rigCam);
  rig.position.set(0, 4, 200); // 220 m away (> mobile 48 m)
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, rigCam);
  assert.equal(ptCtrl.getStats().visibleParticles, 0, 'distant camera rig culls by world position');
  rig.position.set(0, 4, 0); // Move rig near emitter (local cam still 0,0,0), without manual prime
  ptCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, rigCam);
  assert.ok(
    ptCtrl.getStats().visibleParticles > 0,
    'near camera rig un-culls using world position and refreshed parent matrix',
  );
  ptCtrl.dispose();

  // Finding 3c: Translated root group (emitter at local (0,0,-20) -> world (200,0,-20)).
  const shiftedRoot = new THREE.Group();
  shiftedRoot.position.set(200, 0, 0);
  const shiftedCtrl = createWorldParticlesController(shiftedRoot, [chimney], {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
  const worldCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.25, 400);
  worldCam.position.set(200, 4, 0);
  worldCam.lookAt(200, 4, -20);
  shiftedCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, worldCam);
  assert.ok(
    shiftedCtrl.getStats().visibleParticles > 0,
    'translated root group culls in consistent world/local coordinate space',
  );
  shiftedRoot.position.x = 400;
  shiftedCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, worldCam);
  assert.equal(
    shiftedCtrl.getStats().visibleParticles,
    0,
    'moving the root invalidates cached culling',
  );
  shiftedRoot.position.x = 200;
  shiftedCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, worldCam);
  assert.ok(shiftedCtrl.getStats().visibleParticles > 0, 'returning the root restores visibility');
  shiftedCtrl.dispose();

  // Scaled parent root: shader adds billboard extent in view space (unscaled by root scale).
  // With scale = 0.1, local (70, 0, -100) maps to world (7, 0, -10). For a 60 deg fov, aspect 1
  // camera at origin looking down -Z, the right frustum plane at z = -10 is x = 10 * tan(30 deg)
  // ~= 5.77 m. The particle center (x = 7.0 m) is outside the frustum, but a 2.5 m billboard quad
  // extends past x = 5.0 m into the view and must not be culled.
  const scaledParent = new THREE.Group();
  scaledParent.scale.setScalar(0.1);
  const scaledRoot = new THREE.Group();
  scaledParent.add(scaledRoot);
  const scaledPreset = {
    ...ALL_STD_PRESETS,
    sun_dust: {
      ...ALL_STD_PRESETS.sun_dust!,
      sizeStart: 2.5,
      sizeEnd: 2.5,
      curlStrength: 0,
      buoyancy: 0,
      windCoupling: 0,
      lifetime: 1.0,
    },
  };
  const edgeEmitter: WorldAmbientEmitter = {
    preset: 'sun_dust',
    shape: 'point',
    position: [70, 0, -100],
    rateScale: 1,
    seed: 'scaled_edge_quad',
    stageMask: 15,
  };
  const farOutsideEmitter: WorldAmbientEmitter = {
    preset: 'sun_dust',
    shape: 'point',
    position: [150, 0, -100],
    rateScale: 1,
    seed: 'scaled_far_outside',
    stageMask: 15,
  };
  const scaledCam = new THREE.PerspectiveCamera(60, 1, 0.25, 400);
  scaledCam.position.set(0, 0, 0);
  scaledCam.lookAt(0, 0, -10);
  scaledCam.updateMatrixWorld(true);
  scaledCam.updateProjectionMatrix();

  const scaledEdgeCtrl = createWorldParticlesController(scaledRoot, [edgeEmitter], {
    quality: 'mobile',
    presets: scaledPreset,
  });
  scaledEdgeCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, scaledCam);
  assert.ok(
    scaledEdgeCtrl.getStats().visibleParticles > 0,
    'scaled root keeps emitter visible when center is outside frustum but view-space quad overlaps',
  );
  scaledEdgeCtrl.dispose();

  const scaledFarCtrl = createWorldParticlesController(scaledRoot, [farOutsideEmitter], {
    quality: 'mobile',
    presets: scaledPreset,
  });
  scaledFarCtrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, scaledCam);
  assert.equal(
    scaledFarCtrl.getStats().visibleParticles,
    0,
    'scaled root still culls emitter whose view-space billboard quad is outside frustum',
  );
  scaledFarCtrl.dispose();
};

testQualityUpgradeWebGLRenderAndDispose();
testPriorityPropBeforeArea();
testFrustumDistancePlumeAndCoordSpace();
console.log('worldparticleview tests ok');
