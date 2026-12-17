import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { createWorldParticlesController } from '../../../../packages/library/sdk/three/adapters/v185';
import { ALL_STD_PRESETS } from '../support/worldparticles';

// Pure data: emitter softFade packing and tier ambient flags.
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
        stageMask: 15,
      },
      {
        preset: 'ember',
        shape: 'point',
        position: [0, 0, 0],
        seed: 'spark',
        rateScale: 1,
        stageMask: 15,
      },
    ],
    { quality: 'high', presets: ALL_STD_PRESETS },
  );
  controller.update(0, 'night');
  const meshes = controller.group.children as THREE.Mesh<
    THREE.BufferGeometry,
    THREE.ShaderMaterial
  >[];
  assert.equal(controller.getStats().drawCalls, 2);
  assert.ok(ALL_STD_PRESETS.sun_dust!.lit);
  const data = (meshes[0]!.material.uniforms.uEmitterTex!.value as THREE.DataTexture).image
    .data as unknown as Float32Array;
  assert.equal(data[31], Math.fround(ALL_STD_PRESETS.chimney_smoke!.softFade));
  assert.equal(data[63], Math.fround(-1 - ALL_STD_PRESETS.ember!.softFade));
  for (const [name, spec] of Object.entries(LOOK_QUALITY_TIERS)) {
    assert.equal(spec.ambientSoft, name !== 'mobile');
    assert.equal(spec.ambientLit, name !== 'mobile');
  }
  controller.dispose();
  console.log('particlepass: emitter packing + tier ambient flags verified');
}
