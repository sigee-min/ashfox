import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import * as THREE from 'three';

import {
  AMBIENT_PRESET_IDS,
  type WorldAmbientPresetMap,
} from '../../../../library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../library/sdk/spec/look';
import {
  WORLD_HEIGHT_BIN_LAYOUT,
  WORLD_MANIFEST_SCHEMA_VERSION,
  readWorldManifest,
  type WorldAmbientEmitter,
} from '../../../../library/sdk/spec/worldManifest';
import {
  AMBIENT_ENGINE_KINEMATICS,
  createAshfoxRuntime,
  createWorldLifeController,
  createWorldParticlesController,
} from '../../../../library/sdk/three/adapters/v185';
import { generateRuntimeSdk } from '../../src';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import { pickWorldAmbientPresets } from '../../src/compiler/world/village/life';
import {
  WORLD_AMBIENT_STD_MODULE,
  virtualLibraryLogicalPath,
} from '../../src/project/stdlib/resolve';
import { compileShowcaseWorld } from '../support/showworld';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const TIERS: readonly LookQualityTier[] = ['ultra', 'high', 'balanced', 'mobile'];
const STD_AMBIENT_PATH = virtualLibraryLogicalPath(WORLD_AMBIENT_STD_MODULE);
const STD_AMBIENT_SOURCE = fs.readFileSync(path.join(REPO_ROOT, STD_AMBIENT_PATH), 'utf8');
const STD_AMBIENT = resolveWorldAmbient('worldparticles.ashfox', (p) =>
  p === STD_AMBIENT_PATH ? STD_AMBIENT_SOURCE : undefined,
).ambient;

const ALL_STD_PRESETS: WorldAmbientPresetMap = pickWorldAmbientPresets(
  STD_AMBIENT,
  AMBIENT_PRESET_IDS.map((preset): WorldAmbientEmitter =>
    preset === 'chimney_smoke'
      ? {
          preset,
          shape: 'point',
          position: [0, 0, 0],
          rateScale: 1,
          seed: `seed_${preset}`,
          radius: 0.4,
          stageMask: 15,
        }
      : {
          preset,
          shape: 'point',
          position: [0, 0, 0],
          rateScale: 1,
          seed: `seed_${preset}`,
          stageMask: 15,
        },
  ),
);

const cameraLookingAt = (
  pos: readonly [number, number, number],
  target: readonly [number, number, number],
  fov = 60,
): THREE.PerspectiveCamera => {
  const cam = new THREE.PerspectiveCamera(fov, 16 / 9, 0.25, 400);
  cam.position.set(pos[0], pos[1], pos[2]);
  cam.lookAt(target[0], target[1], target[2]);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
};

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

// 1. AC 1: createLifeSmoke and ashfoxWorldSmoke are completely deleted from Three SDK and output.
const testHardCutNoCreateLifeSmoke = (): void => {
  const threeDir = path.join(REPO_ROOT, 'library/sdk/three');
  const files = (fs.readdirSync(threeDir, { recursive: true }) as string[]).filter(
    (f) => f.endsWith('.ts') || f.endsWith('.glsl'),
  );
  for (const rel of files) {
    const src = fs.readFileSync(path.join(threeDir, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\b(createLifeSmoke|ashfoxWorldSmoke|lifeSmokeVertex|lifeSmokeFragment)\b/,
      rel,
    );
    assert.doesNotMatch(src, /\bAMBIENT_RUNTIME_PRESETS\b/, `${rel} has no duplicate preset table`);
  }
  const generated = generateRuntimeSdk('three', ['m']).find(
    (f) => f.fileName === 'ashfox-three.ts',
  );
  assert.ok(generated, 'generated ashfox-three.ts exists');
  assert.doesNotMatch(generated.content, /\b(createLifeSmoke|ashfoxWorldSmoke)\b/);
  assert.doesNotMatch(generated.content, /\bAMBIENT_RUNTIME_PRESETS\b/);
  assert.match(generated.content, /\bcreateWorldParticlesController\b/);
  assert.match(generated.content, /\bashfoxParticleIntegrate\b/);
};

// 2. Finding 5: Authored preset roundtrip from std/core/vfx/ambient.ashfox reaches renderer;
// engine-only kinematics remain distinct and missing presets fail closed.
const testAuthoredPresetRoundtripReachesRenderer = (): void => {
  for (const id of AMBIENT_PRESET_IDS) {
    const k = AMBIENT_ENGINE_KINEMATICS[id];
    assert.ok(Number.isFinite(k.initSpeedY) && Number.isFinite(k.spreadSpeed), `${id} kinematics`);
    assert.deepEqual(Object.keys(k).sort(), ['initSpeedY', 'spreadSpeed']);
  }

  // Mutate HearthFlame's spawn_rate (14 -> 36) and color_start (#fff0b8 -> #22ccff) in source.
  const modifiedSource = STD_AMBIENT_SOURCE.replace(
    /export design HearthFlame \{[\s\S]*?\n  \}/,
    (block) =>
      block
        .replace('spawn_rate: ratio = 14;', 'spawn_rate: ratio = 36;')
        .replace('color_start: color = #fff0b8;', 'color_start: color = #22ccff;'),
  );
  assert.notEqual(modifiedSource, STD_AMBIENT_SOURCE);
  const { ambient } = resolveWorldAmbient('roundtrip.ashfox', (p) =>
    p === STD_AMBIENT_PATH ? modifiedSource : undefined,
  );
  const emitter: WorldAmbientEmitter = {
    preset: 'hearth_flame',
    shape: 'point',
    position: [0, 2, -10],
    rateScale: 1,
    seed: 'hearth_roundtrip',
    stageMask: 15,
  };
  const ambientPresets = pickWorldAmbientPresets(ambient, [emitter]);
  // Validate canonical wire contract carries the resolved preset.
  readWorldManifest({
    schemaVersion: WORLD_MANIFEST_SCHEMA_VERSION,
    id: 'roundtrip_world',
    size: 64,
    chunkSize: 64,
    chunksPerAxis: 1,
    seaLevel: 0,
    heightMin: 0,
    heightMax: 16,
    heightBin: {
      layout: WORLD_HEIGHT_BIN_LAYOUT,
      samplesPerAxis: 4,
      spacing: 16,
      decodeMin: 0,
      decodeMax: 16,
    },
    chunks: [{ cx: 0, cz: 0 }],
    worldState: {
      defaultStage: 'noon',
      timeStages: [],
      life: {
        ambientPresets,
        ambientEmitters: [emitter],
        archetypes: [],
        residents: [],
        animals: [],
        flocks: [],
      },
    },
  });

  const life = createWorldLifeController(
    new THREE.Group(),
    {
      ambientPresets,
      ambientEmitters: [emitter],
      archetypes: [],
      residents: [],
      animals: [],
      flocks: [],
    },
    { proxies: false, quality: 'high' },
  );
  life.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: 0 });
  const mesh = life.group.getObjectByName('ashfoxWorldParticles_puff_additive') as THREE.Mesh;
  assert.ok(mesh instanceof THREE.Mesh);
  // round(36 * 0.75 * 1) = 27 (vs default round(14 * 0.75) = 11).
  assert.equal(
    (mesh.geometry as THREE.InstancedBufferGeometry).instanceCount,
    27,
    'modified spawn_rate reaches renderer instanceCount',
  );
  const tex = (mesh.material as THREE.ShaderMaterial).uniforms.uEmitterTex!
    .value as THREE.DataTexture;
  const data = tex.image.data as Float32Array;
  const expectedColor = new THREE.Color('#22ccff');
  assert.ok(
    Math.abs(data[16]! - expectedColor.r) < 1e-4 &&
      Math.abs(data[17]! - expectedColor.g) < 1e-4 &&
      Math.abs(data[18]! - expectedColor.b) < 1e-4,
    'modified color_start reaches renderer uEmitterTex',
  );
  life.dispose();

  // Fail-closed: omitting required preset throws instead of falling back to a hidden copy.
  assert.throws(
    () =>
      createWorldParticlesController(new THREE.Group(), [emitter], {
        quality: 'high',
      }),
    /missing resolved ambient preset "hearth_flame"/,
  );
};

// 3. AC 2: Per-tier budgets and <= 8 draw calls on densest showcase worlds and a dense stress set.
const testTierBudgetsAndDrawCalls = (): {
  readonly emitters: readonly WorldAmbientEmitter[];
  readonly presets: WorldAmbientPresetMap;
} => {
  const worlds = [
    'thornhold_basin',
    'aethelgard_openworld',
    'frostspire_basin',
    'metro_crossing',
  ] as const;
  let densestEmitters: readonly WorldAmbientEmitter[] = [];
  let densestPresets: WorldAmbientPresetMap = {};
  for (const id of worlds) {
    const compiled = compileShowcaseWorld(id);
    const emitters = compiled.worldState.life?.ambientEmitters ?? [];
    const presets = compiled.worldState.life?.ambientPresets ?? {};
    if (emitters.length > densestEmitters.length) {
      densestEmitters = emitters;
      densestPresets = presets;
    }
    const root = new THREE.Group();
    const ctrl = createWorldParticlesController(root, emitters, {
      quality: 'mobile',
      presets,
    });
    for (const tier of TIERS) {
      ctrl.setQuality(tier);
      for (const stage of ['noon', 'golden_hour', 'night']) {
        ctrl.update(2.1, stage, { x: 2.5, z: 1.5 });
        const stats = ctrl.getStats();
        assert.equal(stats.quality, tier);
        assert.ok(
          stats.visibleParticles <= LOOK_QUALITY_TIERS[tier].ambientParticlesMax,
          `${id}/${tier}/${stage}: particles ${stats.visibleParticles} <= ${LOOK_QUALITY_TIERS[tier].ambientParticlesMax}`,
        );
        assert.ok(
          stats.drawCalls <= LOOK_QUALITY_TIERS[tier].ambientDrawCallsMax && stats.drawCalls <= 8,
          `${id}/${tier}/${stage}: drawCalls ${stats.drawCalls} <= 8`,
        );
      }
    }
    ctrl.dispose();
  }
  assert.ok(densestEmitters.length > 0, 'showcase worlds produce ambient emitters');

  // Dense stress fixture exceeding mobile (4096) and balanced (16384) budgets across all buckets.
  const stress: WorldAmbientEmitter[] = [];
  for (let i = 0; i < 160; i += 1) {
    const x = ((i % 16) - 8) * 2;
    const z = (Math.floor(i / 16) - 5) * 2;
    stress.push({
      preset: i % 2 === 0 ? 'hearth_flame' : 'ember',
      shape: 'point',
      position: [x, 2, z],
      rateScale: 3,
      seed: `stress_prop_${i}`,
      stageMask: 15,
    });
  }
  for (let i = 0; i < 120; i += 1) {
    stress.push({
      preset: i % 2 === 0 ? 'leaf_fall' : 'firefly',
      shape: 'box',
      min: [-20, 0, -20],
      max: [20, 8, 20],
      rateScale: 4,
      seed: `stress_vol_${i}`,
      stageMask: 15,
    });
  }
  const stressRoot = new THREE.Group();
  const stressCtrl = createWorldParticlesController(stressRoot, stress, {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
  for (const tier of TIERS) {
    stressCtrl.setQuality(tier);
    stressCtrl.update(0.016, 'night', { x: 1, z: 1 }, { x: 0, z: 0 });
    const stats = stressCtrl.getStats();
    assert.ok(
      stats.visibleParticles <= LOOK_QUALITY_TIERS[tier].ambientParticlesMax,
      `stress/${tier}: ${stats.visibleParticles} <= ${LOOK_QUALITY_TIERS[tier].ambientParticlesMax}`,
    );
    assert.ok(stats.drawCalls <= 8, `stress/${tier}: drawCalls ${stats.drawCalls} <= 8`);
  }
  stressCtrl.dispose();
  return { emitters: densestEmitters, presets: densestPresets };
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
  renderer.dispose();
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
  shiftedCtrl.dispose();
};

// 7. Finding 4: Valid large manifest (> 4096 emitters) packs 2D emitter texture within WebGL limits.
const testLargeManifestExceedsSingleAxisTexLimit = (): void => {
  const count = 5000;
  const emitters: WorldAmbientEmitter[] = Array.from({ length: count }, (_, i) => ({
    preset: i % 2 === 0 ? 'ember' : 'hearth_flame',
    shape: 'point',
    position: [i * 2, 2, 0],
    rateScale: 1,
    seed: `large_${i}`,
    stageMask: 15,
  }));
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, emitters, {
    quality: 'balanced',
    presets: ALL_STD_PRESETS,
  });
  const mesh = ctrl.group.children[0] as THREE.Mesh;
  const mat = mesh.material as THREE.ShaderMaterial;
  const tex = mat.uniforms.uEmitterTex!.value as THREE.DataTexture;
  const texSize = mat.uniforms.uEmitterTexSize!.value as THREE.Vector2;
  assert.ok(
    tex.image.width <= 4096 && tex.image.height <= 4096,
    `2D emitter texture ${tex.image.width}x${tex.image.height} stays within 4096x4096`,
  );
  assert.equal(texSize.x, tex.image.width);
  assert.equal(texSize.y, tex.image.height);
  assert.ok(tex.image.width * tex.image.height >= count * 8);

  // Camera near the last emitter (#4999 at x = 9998) sees it and stays within budgets.
  const cam = cameraLookingAt([9998, 2, 8], [9998, 2, 0]);
  ctrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, cam);
  const stats = ctrl.getStats();
  assert.ok(stats.visibleEmitters > 0 && stats.visibleParticles > 0);
  assert.ok(
    stats.drawCalls <= 8 &&
      stats.visibleParticles <= LOOK_QUALITY_TIERS.balanced.ambientParticlesMax,
  );
  // Verify emitter #4999 position is encoded at its exact linear texel offset.
  const data = tex.image.data as Float32Array;
  const lastBase = (count - 1) * 8 * 4;
  assert.equal(data[lastBase + 0], (count - 1) * 2);
  ctrl.dispose();
};

// 8. Stage masks fade over exactly 2.0 s, weather gating silences rain/snow in clear weather.
const testStageFadeAndWeatherGating = (): void => {
  const emitters: WorldAmbientEmitter[] = [
    {
      preset: 'firefly',
      shape: 'box',
      min: [-4, 0, -4],
      max: [4, 4, 4],
      rateScale: 1,
      seed: 'meadow_firefly',
      stageMask: 8,
    },
    {
      preset: 'leaf_fall',
      shape: 'box',
      min: [-4, 0, -4],
      max: [4, 6, 4],
      rateScale: 1,
      seed: 'forest_leaf',
      stageMask: 3,
    },
    {
      preset: 'rain',
      shape: 'box',
      min: [-10, 0, -10],
      max: [10, 20, 10],
      rateScale: 1,
      seed: 'weather_rain',
      stageMask: 15,
    },
  ];
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, emitters, {
    quality: 'high',
    presets: ALL_STD_PRESETS,
  });
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  const fireflyMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_puff_additive',
  ) as THREE.Mesh;
  const leafMesh = ctrl.group.getObjectByName(
    'ashfoxWorldParticles_cross_card_alpha',
  ) as THREE.Mesh;
  const rainMesh = ctrl.group.getObjectByName('ashfoxWorldParticles_shard_alpha') as THREE.Mesh;
  assert.equal((fireflyMesh.geometry as THREE.InstancedBufferGeometry).instanceCount, 0);
  assert.ok((leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0);
  assert.equal((rainMesh.geometry as THREE.InstancedBufferGeometry).instanceCount, 0);

  const uStage = (fireflyMesh.material as THREE.ShaderMaterial).uniforms.uStage!
    .value as THREE.Vector4;
  ctrl.update(1.0, 'night', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  assert.ok(Math.abs(uStage.y - 0.5) < 1e-6 && Math.abs(uStage.w - 0.5) < 1e-6);
  assert.ok((fireflyMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0);
  ctrl.update(1.0, 'night', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  assert.ok(Math.abs(uStage.y) < 1e-6 && Math.abs(uStage.w - 1) < 1e-6);
  assert.equal((leafMesh.geometry as THREE.InstancedBufferGeometry).instanceCount, 0);

  ctrl.update(0.016, 'night', { x: 3, z: 2 }, { x: 0, z: 0 }, undefined, undefined, 'rain');
  assert.ok((rainMesh.geometry as THREE.InstancedBufferGeometry).instanceCount > 0);
  ctrl.dispose();
};

// 9. AC 3 (CPU <= 0.2 ms) & AC 5 (zero per-frame allocations in integrated world.update) + dispose.
const testCpuBudgetZeroAllocAndDispose = async (densest: {
  readonly emitters: readonly WorldAmbientEmitter[];
  readonly presets: WorldAmbientPresetMap;
}): Promise<void> => {
  const root = new THREE.Group();
  const ctrl = createWorldParticlesController(root, densest.emitters, {
    quality: 'high',
    presets: densest.presets,
  });
  const cam = cameraLookingAt([0, 24, 30], [0, 12, 0]);
  const wind = { x: 2.2, z: 1.4 };
  const skyColor = new THREE.Color('#6ca2df');

  for (let i = 0; i < 60; i += 1) {
    cam.position.set(Math.sin(i * 0.1) * 40, 24, Math.cos(i * 0.1) * 40);
    cam.lookAt(0, 12, 0);
    ctrl.update(0.016, 'noon', wind, cam.position, cam, skyColor, 'clear');
  }

  let typedArrayAllocs = 0;
  const origF32 = globalThis.Float32Array;
  const origI32 = globalThis.Int32Array;
  const origU8 = globalThis.Uint8Array;
  const wrapCtor = <
    T extends Float32ArrayConstructor | Int32ArrayConstructor | Uint8ArrayConstructor,
  >(
    Ctor: T,
  ): T =>
    new Proxy(Ctor, {
      construct(target, args, newTarget) {
        typedArrayAllocs += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
  globalThis.Float32Array = wrapCtor(origF32);
  globalThis.Int32Array = wrapCtor(origI32);
  globalThis.Uint8Array = wrapCtor(origU8);

  const frames = 500;
  let elapsedMs = 0;
  try {
    const t0 = performance.now();
    for (let i = 0; i < frames; i += 1) {
      const a = i * 0.05;
      cam.position.set(Math.sin(a) * 45, 22, Math.cos(a) * 45);
      cam.lookAt(0, 10, 0);
      ctrl.update(0.016, 'noon', wind, cam.position, cam, skyColor, 'clear');
    }
    elapsedMs = performance.now() - t0;
  } finally {
    globalThis.Float32Array = origF32;
    globalThis.Int32Array = origI32;
    globalThis.Uint8Array = origU8;
  }
  const msPerFrame = elapsedMs / frames;
  assert.equal(typedArrayAllocs, 0, 'zero TypedArray allocations in particle update path');
  assert.ok(msPerFrame <= 0.2, `CPU culling & budget ${msPerFrame.toFixed(4)} ms/frame <= 0.2 ms`);

  // Verify every GPU resource (geometry, material, DataTexture) disposes exactly once.
  const resources = new Set<THREE.BufferGeometry | THREE.Material | THREE.Texture>();
  ctrl.group.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    resources.add(obj.geometry);
    const mat = obj.material as THREE.ShaderMaterial;
    resources.add(mat);
    const tex = mat.uniforms.uEmitterTex?.value;
    if (tex instanceof THREE.Texture) resources.add(tex);
  });
  let disposedCount = 0;
  for (const r of resources)
    r.addEventListener('dispose', () => {
      disposedCount += 1;
    });
  ctrl.dispose();
  ctrl.dispose();
  ctrl.update(0.016, 'noon', wind, cam.position, cam, skyColor, 'clear');
  assert.equal(
    disposedCount,
    resources.size,
    'every geometry, material, and DataTexture disposed once',
  );
  assert.equal(root.children.length, 0);

  // Finding 6: Integrated world.update(dt, camera) with attached atmosphere allocates neither
  // TypedArrays nor ordinary objects (uses non-allocating atmosphere.getSkyColor()).
  const worldScene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene: worldScene,
    loader: {
      loadAsync: async () => {
        const g = new THREE.Group();
        g.add(new THREE.Mesh(new THREE.PlaneGeometry(64, 64), new THREE.MeshStandardMaterial()));
        return {
          scene: g,
          animations: [],
        } as unknown as Awaited<
          ReturnType<import('three/examples/jsm/loaders/GLTFLoader.js').GLTFLoader['loadAsync']>
        >;
      },
    },
  });
  const world = await runtime.loadWorld('alloc_world', {
    enableAtmosphere: true,
    quality: 'high',
    manifest: {
      schemaVersion: WORLD_MANIFEST_SCHEMA_VERSION,
      id: 'alloc_world',
      size: 64,
      chunkSize: 64,
      chunksPerAxis: 1,
      seaLevel: 0,
      heightMin: 0,
      heightMax: 16,
      horizonFile: 'horizon.glb',
      heightBin: {
        layout: WORLD_HEIGHT_BIN_LAYOUT,
        samplesPerAxis: 4,
        spacing: 16,
        decodeMin: 0,
        decodeMax: 16,
      },
      chunks: [
        {
          cx: 0,
          cz: 0,
          boundsMin: [-32, 0, -32],
          boundsMax: [32, 16, 32],
          heightMin: 0,
          heightMax: 16,
        },
      ],
      worldState: {
        defaultStage: 'noon',
        timeStages: [
          {
            stage: 'noon',
            sunElevationDeg: 55,
            sunAzimuthDeg: 140,
            skyColor: '#4c82c8',
            horizonColor: '#b8d4f0',
            fogColor: '#b8d4f0',
            fogDensity: 0.002,
            ambientRgb: [0.6, 0.65, 0.72],
          },
        ],
        weatherPresets: [],
        nightLights: [],
        life: {
          ambientPresets: densest.presets,
          ambientEmitters: densest.emitters,
          archetypes: [],
          residents: [],
          animals: [],
          flocks: [],
        },
      },
    },
  });
  assert.ok(world.atmosphere, 'world has attached atmosphere');
  assert.equal(
    world.atmosphere.getSkyColor(),
    world.atmosphere.getSkyColor(),
    'getSkyColor returns a stable non-allocating reference',
  );
  // Spy on getWaterEnv to ensure world.update does not call the allocating env snapshot.
  let waterEnvCalls = 0;
  const origGetWaterEnv = world.atmosphere.getWaterEnv;
  (world.atmosphere as { getWaterEnv: typeof origGetWaterEnv }).getWaterEnv = () => {
    waterEnvCalls += 1;
    return origGetWaterEnv();
  };
  const worldCam = cameraLookingAt([0, 12, 20], [0, 8, 0]);
  for (let i = 0; i < 120; i += 1) world.update(0.016, worldCam);
  assert.equal(waterEnvCalls, 0, 'world.update never calls allocating getWaterEnv()');

  // Measure V8 new-space heap growth over 1000 steady-state integrated world.update calls
  // (plus TypedArray constructor proxy). Even one 64 B object/frame would add >= 64 KB.
  const newSpaceUsed = (): number =>
    v8.getHeapSpaceStatistics().find((s) => s.space_name === 'new_space')?.space_used_size ?? 0;
  let integratedTypedAllocs = 0;
  globalThis.Float32Array = new Proxy(origF32, {
    construct(target, args, newTarget) {
      integratedTypedAllocs += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });
  const beforeBytes = newSpaceUsed();
  try {
    for (let i = 0; i < 1000; i += 1) world.update(0.016, worldCam);
  } finally {
    globalThis.Float32Array = origF32;
  }
  const afterBytes = newSpaceUsed();
  const deltaBytes = afterBytes >= beforeBytes ? afterBytes - beforeBytes : 0;
  assert.equal(integratedTypedAllocs, 0, 'zero TypedArray allocations in integrated world.update');
  assert.ok(
    deltaBytes < 16384,
    `integrated world.update new-space growth ${deltaBytes} B over 1000 frames (< 16 KiB)`,
  );
  world.dispose();
  runtime.dispose();
};

const run = async (): Promise<void> => {
  testHardCutNoCreateLifeSmoke();
  testAuthoredPresetRoundtripReachesRenderer();
  const densest = testTierBudgetsAndDrawCalls();
  testQualityUpgradeWebGLRenderAndDispose();
  testPriorityPropBeforeArea();
  testFrustumDistancePlumeAndCoordSpace();
  testLargeManifestExceedsSingleAxisTexLimit();
  testStageFadeAndWeatherGating();
  await testCpuBudgetZeroAllocAndDispose(densest);
  console.log('worldparticles tests ok');
};

const pending = run();
const registry = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (registry) {
  registry.push(pending);
} else {
  pending.catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
