import assert from 'node:assert/strict';
import * as THREE from 'three';
import { mockRenderer } from '../support/csmrenderer';
import { renderSky, skyModes } from '../support/skypixels';

// The worldreuse browser probe checks the resulting RGBA pixels on real WebGL.
for (const mode of skyModes) {
  const scene = new THREE.Scene();
  const { renderer } = mockRenderer(scene, 64, 48);
  const draw = renderer.render.bind(renderer);
  const passes: boolean[] = [];
  const uniforms: THREE.IUniform[] = [];
  renderer.render = (subject, camera) => {
    if (subject === scene) {
      const sky = scene.getObjectByName('ashfoxWorldSky');
      assert.ok(sky instanceof THREE.Mesh && sky.material instanceof THREE.ShaderMaterial);
      const pass = sky.material.uniforms.uAshfoxReceiverPass;
      passes.push(pass.value);
      uniforms.push(pass);
    }
    draw(subject, camera);
  };
  renderSky(scene, renderer, mode);
  assert.deepEqual(passes, [mode !== 'direct'], mode);
  for (const pass of uniforms) assert.equal(pass.value, false, mode);
}
