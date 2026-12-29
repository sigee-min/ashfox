import assert from 'node:assert/strict';
import * as THREE from 'three';
import { STOCK_QUALITY } from '../../../library/sdk/spec/look';
import { createWorldParticlesController } from '../../../library/sdk/three/adapters/v185';
import { ALL_STD_PRESETS } from '../../../engine-core/tests/support/worldparticles';

// Public emitter visibility follows authored stage ids.
{
  const scene = new THREE.Scene();
  const controller = createWorldParticlesController(
    scene,
    [
      {
        preset: 'chimney_smoke',
        shape: 'point',
        position: [0, 0, 0],
        radius: 0.4,
        seed: 'smoke',
        rateScale: 1,
      },
      {
        preset: 'ember',
        shape: 'point',
        position: [0, 0, 0],
        seed: 'spark',
        rateScale: 1,
      },
    ],
    {
      quality: 'high',
      presets: {
        ...ALL_STD_PRESETS,
        ember: { ...ALL_STD_PRESETS.ember!, stages: ['polar_night'] },
      },
    },
  );
  controller.update(0, 'polar_night');
  assert.equal(controller.getStats().drawCalls, 2);
  assert.ok(ALL_STD_PRESETS.sun_dust!.lit);
  controller.update(1, 'polar_day');
  controller.update(1, 'polar_day');
  assert.equal(controller.getStats().drawCalls, 1);
  for (const [name, spec] of Object.entries(STOCK_QUALITY)) {
    assert.equal(spec.ambientSoft, name !== 'mobile');
    assert.equal(spec.ambientLit, name !== 'mobile');
  }
  controller.dispose();
  console.log('particlepass: emitter visibility + tier ambient flags verified');
}
