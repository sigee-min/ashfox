import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  compileVfxRecipe,
  VFX_RUNTIME_BLEND,
  VFX_SHOWCASE_PRESETS,
  vfxParticleLifeAt,
  type TextureAsset,
  type VfxBlendMode,
} from '@ashfox/engine-core';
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
const base = VFX_SHOWCASE_PRESETS.flame_cleave;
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
const loop = compileVfxRecipe(VFX_SHOWCASE_PRESETS.hearth_embers);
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
