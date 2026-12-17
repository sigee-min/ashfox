import * as THREE from 'three';

interface BeforeRenderSceneData {
  __ashfoxBeforeRender?: Array<
    (renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) => void
  >;
}

/** Direct Three.js world observation output using the renderer's built-in display transform. */
export class ObservationOutput {
  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
  ) {}

  render(camera: THREE.Camera, transparent: boolean): void {
    const ud = this.scene.userData as BeforeRenderSceneData;
    for (const hook of ud.__ashfoxBeforeRender ?? []) hook(this.renderer, this.scene, camera);
    if (!transparent) {
      this.renderer.render(this.scene, camera);
      return;
    }
    const sky = this.scene.getObjectByName('ashfoxWorldSky');
    const visible = sky?.visible;
    const color = this.renderer.getClearColor(new THREE.Color());
    const alpha = this.renderer.getClearAlpha();
    if (sky) sky.visible = false;
    this.renderer.setClearColor(0, 0);
    try {
      this.renderer.render(this.scene, camera);
    } finally {
      this.renderer.setClearColor(color, alpha);
      if (sky) sky.visible = visible!;
    }
  }

  dispose(): void {}
}
