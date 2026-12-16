import { stdVfxPalette } from '../../../../packages/engine-core/tests/support/vfxpalette';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  compileVfxRecipe,
  emitVfxGlb,
  VFX_RUNTIME_BLEND,
  vfxParticleLifeAt,
  type VfxBlendMode,
} from '@ashfox/engine-core';
import { loadVfxGlbScene } from '@ashfox/render-core';
import { isThreeMesh } from '../../../../packages/render-core/src/threeGuards';

type VfxRecipe = Parameters<typeof compileVfxRecipe>[0];

// #R2-16/#R2-28: canonical GLB previews use the shared blend table and never re-multiply alpha.
const expectBlend = (mat: THREE.Material, mode: VfxBlendMode, where: string): void => {
  assert.equal(mat.premultipliedAlpha, false, `${where}: straight alpha is applied once`);
  assert.equal(mat.blending, THREE[VFX_RUNTIME_BLEND[mode].three], `${where}: blending`);
};

const modes = Object.keys(VFX_RUNTIME_BLEND) as VfxBlendMode[];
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
      texture: {
        kind: 'slash_streak',
        width: 64,
        height: 64,
        blendMode: 'additive',
        seed: 11,
        posterize: 4,
      },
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

const runChecks = async () => {
  for (const mode of modes) {
    const recipe = {
      ...base,
      elements: base.elements.map((el) => ({ ...el, blendMode: mode })),
      emitters: base.emitters.map((em) => ({ ...em, blendMode: mode })),
    };
    const handle = await loadVfxGlbScene(emitVfxGlb(compileVfxRecipe(recipe)));
    try {
      let count = 0;
      handle.root.traverse((obj) => {
        if (!isThreeMesh(obj)) return;
        count += 1;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) expectBlend(m, mode, `${mode}/${obj.name}`);
      });
      assert.ok(count > 0, `${mode} VFX GLB contains rendered meshes`);
    } finally {
      handle.dispose();
    }
  }

  // #R2-27: looping VFX GLB wraps lives over the seam identically in the uploaded GPU tracks.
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
  assert.equal(loop.loop, 'loop');
  const loopHandle = await loadVfxGlbScene(emitVfxGlb(loop));
  try {
    let keys: THREE.DataTexture | undefined;
    const liveAt = (t: number) => {
      loopHandle.poseAt(t);
      let count = 0;
      loopHandle.root.traverse((obj) => {
        if (!isThreeMesh(obj) || !(obj.material instanceof THREE.ShaderMaterial)) return;
        const { uKeys, uTime } = obj.material.uniforms;
        const texture = uKeys!.value as THREE.DataTexture;
        if (keys) assert.equal(texture, keys, 'one immutable track texture');
        keys = texture;
        assert.equal(uTime!.value, t);
        const data = texture.image.data;
        assert.ok(data instanceof Float32Array);
        assert.ok(obj.geometry instanceof THREE.InstancedBufferGeometry);
        assert.equal(obj.geometry.instanceCount, 24);
        for (let i = 0; i < obj.geometry.instanceCount; i++) {
          const birth = data[8 + 4 * data[2]! + i * 8 + 3]!,
            death = data[8 + 4 * data[2]! + i * 8 + 4]!;
          const age = (t - birth + data[0]!) % data[0]!;
          if (age < death - birth) count++;
        }
      });
      assert.ok(count > 0);
      return count;
    };
    const end = loop.durationSeconds;
    const wrapped = loop.particleBursts.flatMap((b) => b.tracks).filter((tr) => tr.deathTime > end);
    assert.ok(wrapped.length > 0, 'wrap_probe has lives that cross the seam');
    assert.equal(liveAt(1e-3), liveAt(end - 1e-3), 'seam keeps the same live particles');
    for (const tr of wrapped) {
      const u = vfxParticleLifeAt(tr, 1e-3, loop);
      assert.ok(u !== undefined && u > 0, 'wrapped particle is alive after the seam');
    }
  } finally {
    loopHandle.dispose();
  }
};
void runChecks();
