import { stdVfxPalette } from '../../../../packages/engine-core/tests/support/vfxpalette';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  waitForMeshoptEncoder,
  compileVfxRecipe,
  emitVfxGlb,
  evalScalarLifeCurve,
  parseVfxSource,
  VFX_RUNTIME_BLEND,
  vfxParticleLifeAt,
  type VfxBlendMode,
} from '@ashfox/engine-core';
import { loadVfxGlbScene } from '@ashfox/render-core';
import { gameWireFixture } from '../../../engine-core/tests/support/gamewire';
import { createAshfoxRuntime } from '../../../library/sdk/three/adapters/v185';
import { parseGlbBytes } from '../../src/glbLoad';
import { isThreeMesh } from '../../../../packages/render-core/src/threeGuards';

type VfxRecipe = Parameters<typeof compileVfxRecipe>[0];

const base: VfxRecipe = {
  schema: 'ashfox 1',
  kind: 'vfx',
  name: 'blend_probe',
  durationSeconds: 0.65,
  fps: 30,
  loop: 'once',
  palette: stdVfxPalette('EmberSolar'),
  elements: [
    {
      id: 'main_slash',
      startTime: 0.08,
      endTime: 0.38,
      blendMode: 'additive',
      primitive: {
        kind: 'slash_arc',
        innerRadius: 7,
        outerRadius: 18,
        thetaStartDeg: -85,
        thetaEndDeg: 105,
        pitchTwistDeg: 16,
        crossed: true,
      },
      texture: parseVfxSource(
        'ashfox 1 vfx flat { palette { core = #ffffff; mid = #ffffff; edge = #ffffff;' +
          ' smoke = #ffffff; } resource flat : texture { color = core; alpha = u; }' +
          ' element e : ring { texture flat {} } }',
        'flat.ashfox',
      ).recipe!.elements[0]!.texture,
      colorRole: 'core',
      scaleCurve: [
        { t: 0, value: 0.7 },
        { t: 0.4, value: 1.15, easing: 'ease_out' },
        { t: 1, value: 1.25 },
      ],
      alphaCurve: [
        { t: 0, value: 0.4 },
        { t: 0.25, value: 1, easing: 'snap' },
        { t: 1, value: 0, easing: 'ease_in' },
      ],
    },
  ],
  emitters: [
    {
      id: 'sparks',
      startTime: 0.1,
      endTime: 0.6,
      seed: 42,
      count: 16,
      shape: 'cone',
      shapeParams: { angleDeg: 55, radius: 3 },
      particle: 'shard',
      speedMin: 18,
      speedMax: 34,
      lifeMin: 0.25,
      lifeMax: 0.52,
      gravity: -28,
      drag: 1.4,
      sizeOverLife: [
        { t: 0, value: 1.2 },
        { t: 1, value: 0 },
      ],
      colorOverLife: ['core', 'mid', 'edge'],
      blendMode: 'additive',
    },
  ],
};

void (async () => {
  await waitForMeshoptEncoder();
  // 1. Canonical GLB blend modes + life-curve easing parity with engine evaluator.
  for (const mode of Object.keys(VFX_RUNTIME_BLEND) as VfxBlendMode[]) {
    const compiled = compileVfxRecipe({
      ...base,
      elements: base.elements.map((el) => ({ ...el, blendMode: mode })),
      emitters: base.emitters.map((em) => ({ ...em, blendMode: mode })),
    });
    const handle = await loadVfxGlbScene(emitVfxGlb(compiled));
    try {
      let count = 0;
      handle.root.traverse((obj) => {
        if (!isThreeMesh(obj)) return;
        count += 1;
        for (const m of Array.isArray(obj.material) ? obj.material : [obj.material]) {
          assert.equal(m.premultipliedAlpha, false);
          assert.equal(m.blending, THREE[VFX_RUNTIME_BLEND[mode].three]);
        }
      });
      assert.ok(count > 0);
      if (mode === 'additive') {
        const slash = compiled.elements[0]!;
        const node = handle.root.getObjectByName('vfx_el_main_slash')!;
        for (const u of [0.1, 0.2, 0.55, 0.8]) {
          handle.poseAt(slash.startTime + (slash.endTime - slash.startTime) * u);
          assert.ok(
            Math.abs(node.scale.x - Math.max(1e-4, evalScalarLifeCurve(slash.scaleCurve, u))) <
              0.03,
          );
        }
        handle.poseAt(slash.startTime + (slash.endTime - slash.startTime) * 0.2);
        assert.ok(Math.abs(node.scale.x - 1.0375) < 0.03);
      }
    } finally {
      handle.dispose();
    }
  }

  // 2. Looping VFX GLB wraps particle lives seamlessly over duration seam.
  const loop = compileVfxRecipe({
    schema: 'ashfox 1',
    kind: 'vfx',
    name: 'wrap_probe',
    durationSeconds: 1.2,
    fps: 24,
    loop: 'loop',
    palette: stdVfxPalette('HearthGold'),
    elements: [],
    emitters: [
      {
        id: 'rising_sparks',
        startTime: 0,
        endTime: 1.18,
        seed: 503,
        count: 24,
        shape: 'cone',
        shapeParams: { angleDeg: 30, radius: 2.5 },
        particle: 'voxel_cube',
        speedMin: 6,
        speedMax: 13,
        lifeMin: 0.45,
        lifeMax: 0.95,
        gravity: 6,
        drag: 1.0,
        sizeOverLife: [
          { t: 0, value: 0.45 },
          { t: 0.5, value: 0.7 },
          { t: 1, value: 0 },
        ],
        colorOverLife: ['core', 'mid', 'edge'],
        blendMode: 'additive',
      },
    ],
  });
  const glb = emitVfxGlb(loop);
  const scene = new THREE.Scene();
  const asset = { id: 'vfx.wrap', kind: 'vfx', model: 'wrap.glb', loop: 'loop' } as const;
  const runtime = createAshfoxRuntime({
    scene,
    manifest: gameWireFixture([{ ...asset, durationSeconds: loop.durationSeconds }]),
    loader: { loadAsync: () => parseGlbBytes(glb) },
  });
  const hits = await Promise.all(
    [1, 2].map((scale) => runtime.spawnVfx('wrap', scene, { attach: 'world', scale })),
  );
  for (const remaining of [2, 1, 0]) {
    runtime.update(0.1);
    scene.updateMatrixWorld();
    const meshes = scene.getObjectsByProperty('isMesh', true);
    assert.equal(meshes.length, Number(remaining > 0));
    if (remaining) {
      assert.equal(
        (meshes[0] as THREE.Mesh<THREE.InstancedBufferGeometry>).geometry.instanceCount,
        remaining * loop.particleBursts[0]!.tracks.length,
      );
      hits.pop()!.stop();
    }
  }
  runtime.dispose();
  const loopHandle = await loadVfxGlbScene(glb);
  try {
    const liveAt = (t: number) => {
      loopHandle.poseAt(t);
      const meshes = loopHandle.root.getObjectsByProperty('isMesh', true);
      assert.equal(meshes.length, 1);
      return loop.particleBursts[0]!.tracks.filter(
        (tr) => vfxParticleLifeAt(tr, t, loop) !== undefined,
      ).length;
    };
    const wrapped = loop.particleBursts
      .flatMap((b) => b.tracks)
      .filter((tr) => tr.deathTime > loop.durationSeconds);
    assert.ok(wrapped.length > 0);
    assert.equal(liveAt(1e-3), liveAt(loop.durationSeconds - 1e-3));
    for (const tr of wrapped) assert.ok((vfxParticleLifeAt(tr, 1e-3, loop) ?? 0) > 0);
  } finally {
    loopHandle.dispose();
  }
})();
