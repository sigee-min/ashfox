import { stdVfxPalette } from '../../../../packages/engine-core/tests/support/vfxpalette';
import assert from 'node:assert/strict';
import { compileVfxRecipe, emitVfxGlb, evalScalarLifeCurve } from '@ashfox/engine-core';
import { loadVfxGlbScene } from '@ashfox/render-core';

// The canonical GLB observation preview must ease element life curves like the engine evaluator.
const vfx = compileVfxRecipe({
  schema: 'ashfox 1',
  kind: 'vfx',
  name: 'easing_probe',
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
      },
      texture: { kind: 'slash_streak', width: 64, height: 64, blendMode: 'additive', seed: 11 },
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
  emitters: [],
});

const runChecks = async () => {
  const scene = await loadVfxGlbScene(emitVfxGlb(vfx));
  try {
    const slash = vfx.elements.find((el) => el.id === 'main_slash');
    assert.ok(slash, 'easing_probe keeps its main_slash element');
    const slashNode = scene.root.getObjectByName('vfx_el_main_slash');
    assert.ok(slashNode, 'canonical VFX GLB exposes vfx_el_main_slash node');
    const { startTime, endTime, scaleCurve, alphaCurve } = slash;
    assert.ok(scaleCurve.some((stop) => stop.easing === 'ease_out'));
    assert.ok(alphaCurve.some((stop) => stop.easing === 'snap'));
    for (const u of [0.1, 0.2, 0.3, 0.55, 0.8]) {
      scene.poseAt(startTime + (endTime - startTime) * u);
      const expected = Math.max(1e-4, evalScalarLifeCurve(scaleCurve, u));
      assert.ok(Math.abs(slashNode.scale.x - expected) < 0.03, `scale at u=${u}`);
    }
    // Halfway into the ease_out segment (0.7 -> 1.15) the eased scale is 0.7 + 0.45 * 0.75.
    scene.poseAt(startTime + (endTime - startTime) * 0.2);
    assert.ok(Math.abs(slashNode.scale.x - 1.0375) < 0.03);
  } finally {
    scene.dispose();
  }
};
void runChecks();
