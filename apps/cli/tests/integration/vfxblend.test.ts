import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  compileVfxRecipe,
  VFX_PALETTES,
  VFX_RUNTIME_BLEND,
  vfxParticleLifeAt,
  type TextureAsset,
  type VfxBlendMode,
} from '@ashfox/engine-core';
type VfxRecipe = Parameters<typeof compileVfxRecipe>[0];
import {
  buildStandardMaterial,
  createVfxThreeGroup,
  evaluateVfxThreeGroup,
} from '@ashfox/render-core';

// #R2-16/#R2-28: render-core previews read the shared blend table and never re-multiply alpha.
const expectBlend = (mat: THREE.Material, mode: VfxBlendMode, where: string): void => {
  assert.equal(mat.premultipliedAlpha, false, `${where}: straight alpha is applied once`);
  assert.equal(mat.blending, THREE[VFX_RUNTIME_BLEND[mode].three], `${where}: blending`);
};

const modes = Object.keys(VFX_RUNTIME_BLEND) as VfxBlendMode[];
const base: VfxRecipe = {
  schema: 'ashfox 1',
  kind: 'vfx',
  name: 'flame_cleave',
  durationSeconds: 0.65,
  fps: 30,
  loop: 'once',
  palette: VFX_PALETTES.EmberSolar,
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
for (const mode of modes) {
  const recipe = {
    ...base,
    elements: base.elements.map((el) => ({ ...el, blendMode: mode })),
    emitters: base.emitters.map((em) => ({ ...em, blendMode: mode })),
  };
  const scene = createVfxThreeGroup(compileVfxRecipe(recipe));
  try {
    for (const el of scene.elements) expectBlend(el.material, mode, `element ${el.spec.id}`);
    for (const burst of scene.bursts) {
      for (const p of burst.particles) expectBlend(p.material, mode, `burst ${burst.spec.id}`);
    }
  } finally {
    scene.dispose();
  }
}

const texture = (metadata: TextureAsset['metadata']): TextureAsset => ({
  id: 'tex:vfx',
  name: 'vfx',
  width: 16,
  height: 16,
  source: { bucket: 'inline', key: 'vfx.png', contentType: 'image/png', contentHash: 'sha256:v' },
  visible: true,
  sampling: 'nearest',
  colorSpace: 'srgb',
  renderMode: 'default',
  renderSides: 'double',
  ...(metadata ? { metadata } : {}),
});
for (const mode of modes) {
  for (const unlit of [true, false]) {
    const mat = buildStandardMaterial(
      {
        texture: texture({ ashfoxBlendMode: mode, ...(unlit ? { ashfoxUnlit: true } : {}) }),
        map: null,
        mrMap: null,
      },
      0,
    );
    expectBlend(mat, mode, `scene material ${mode} unlit=${unlit}`);
    mat.dispose();
  }
}

// #R2-27: a looping preview wraps lives over the seam, so particles alive just before the end
// are the ones alive just after t = 0, and each shows its authored life fraction.
const loop = compileVfxRecipe({
  schema: 'ashfox 1',
  kind: 'vfx',
  name: 'hearth_embers',
  durationSeconds: 1.2,
  fps: 24,
  loop: 'loop',
  palette: VFX_PALETTES.HearthGold,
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
const loopScene = createVfxThreeGroup(loop);
try {
  const visibleAt = (t: number): number => {
    evaluateVfxThreeGroup(loopScene, t);
    return loopScene.bursts.reduce(
      (n, b) => n + b.particles.filter((p) => p.mesh.visible).length,
      0,
    );
  };
  const end = loop.durationSeconds;
  const wrapped = loop.particleBursts.flatMap((b) => b.tracks).filter((tr) => tr.deathTime > end);
  assert.ok(wrapped.length > 0, 'hearth_embers has lives that cross the seam');
  assert.equal(visibleAt(1e-3), visibleAt(end - 1e-3), 'seam keeps the same live particles');
  for (const tr of wrapped) {
    const u = vfxParticleLifeAt(tr, 1e-3, loop);
    assert.ok(u !== undefined && u > 0, 'wrapped particle is alive after the seam');
  }
} finally {
  loopScene.dispose();
}
