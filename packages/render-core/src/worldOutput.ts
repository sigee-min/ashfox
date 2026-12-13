import * as THREE from 'three';
import { createAshfoxWorldPost } from '../../library/sdk/three/adapters/v185';
import type { WorldObservationLook } from './observation/contract';

/** Coverage and SSR receiver weights share the HDR alpha channel. Keep one post budget. */
export class ObservationOutput {
  private post?: ReturnType<typeof createAshfoxWorldPost>;
  private transparent = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    private readonly quality: WorldObservationLook['quality'],
  ) {}

  render(camera: THREE.Camera, transparent: boolean): void {
    if (!this.post || transparent !== this.transparent) {
      this.post?.dispose();
      this.post = createAshfoxWorldPost(this.renderer, this.scene, {
        quality: this.quality,
        alpha: transparent ? 'coverage' : 'receiver',
      });
      this.post.setEnabled(true);
      this.transparent = transparent;
    }
    if (!transparent) {
      this.post.render(camera, 0);
      return;
    }
    const sky = this.scene.getObjectByName('ashfoxWorldSky');
    const visible = sky?.visible;
    const color = this.renderer.getClearColor(new THREE.Color());
    const alpha = this.renderer.getClearAlpha();
    if (sky) sky.visible = false;
    this.renderer.setClearColor(0, 0);
    try {
      this.post.render(camera, 0);
    } finally {
      this.renderer.setClearColor(color, alpha);
      if (sky) sky.visible = visible!;
    }
  }

  dispose(): void {
    this.post?.dispose();
  }
}
