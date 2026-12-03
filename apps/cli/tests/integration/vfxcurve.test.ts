import assert from 'node:assert/strict';
import { compileVfxRecipe, evalScalarLifeCurve, VFX_SHOWCASE_PRESETS } from '@ashfox/engine-core';
import { createVfxThreeGroup, evaluateVfxThreeGroup } from '@ashfox/render-core';

// The observation preview must ease element life curves exactly like the engine evaluator.
const vfx = compileVfxRecipe(VFX_SHOWCASE_PRESETS.flame_cleave);
const scene = createVfxThreeGroup(vfx);
try {
  const slash = scene.elements.find((el) => el.spec.id === 'main_slash');
  assert.ok(slash, 'flame_cleave keeps its main_slash element');
  const { startTime, endTime, scaleCurve, alphaCurve } = slash.spec;
  assert.ok(scaleCurve.some((stop) => stop.easing === 'ease_out'));
  assert.ok(alphaCurve.some((stop) => stop.easing === 'snap'));
  for (const u of [0.1, 0.2, 0.3, 0.55, 0.8]) {
    evaluateVfxThreeGroup(scene, startTime + (endTime - startTime) * u);
    const scale = Math.max(1e-4, evalScalarLifeCurve(scaleCurve, u));
    const alpha = Math.max(0, Math.min(1, evalScalarLifeCurve(alphaCurve, u)));
    assert.ok(Math.abs(slash.mesh.scale.x - scale) < 1e-9, `scale at u=${u}`);
    assert.ok(Math.abs(slash.material.opacity - alpha) < 1e-9, `alpha at u=${u}`);
  }
  // Halfway into the ease_out segment (0.7 -> 1.15) the eased scale is 0.7 + 0.45 * 0.75.
  evaluateVfxThreeGroup(scene, startTime + (endTime - startTime) * 0.2);
  assert.ok(Math.abs(slash.mesh.scale.x - 1.0375) < 1e-9);
} finally {
  scene.dispose();
}
