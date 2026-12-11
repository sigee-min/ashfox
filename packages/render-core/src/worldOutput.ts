import * as THREE from 'three';
import type { mountAshfoxWorldWater } from '../../../library/sdk/three/adapters/v185';

const OBSERVATION_FOG_FRAGMENT = THREE.ShaderChunk.fog_fragment.replace(
  'mix( gl_FragColor.rgb, fogColor, fogFactor )',
  'mix( gl_FragColor.rgb, uAshfoxObservationSrgb ? sRGBTransferOETF( vec4( fogColor, 1.0 ) ).rgb : fogColor, fogFactor )',
);
if (OBSERVATION_FOG_FRAGMENT === THREE.ShaderChunk.fog_fragment) {
  throw new Error('Three.js fog_fragment chunk format changed');
}

/**
 * The direct canvas and the HDR post target differ only in output encoding for
 * world materials. Keep one linear shader program per material and select the
 * exact Three.js sRGB transfer at draw time, before blending into the canvas.
 */
export class ObservationOutput {
  private readonly srgb = { value: false };
  private readonly bound = new WeakMap<THREE.Material, THREE.Material['onBeforeCompile']>();

  bind(material: THREE.Material): void {
    if (this.bound.get(material) === material.onBeforeCompile) return;
    const compile = material.onBeforeCompile;
    const key = material.customProgramCacheKey();
    const wrapped: THREE.Material['onBeforeCompile'] = (shader, renderer) => {
      compile.call(material, shader, renderer);
      const hasColorspace = shader.fragmentShader.includes('#include <colorspace_fragment>');
      const hasFog = shader.fragmentShader.includes('#include <fog_fragment>');
      if (!hasColorspace && !hasFog) return;
      shader.uniforms.uAshfoxObservationSrgb = this.srgb;
      let fragmentShader = shader.fragmentShader;
      if (hasColorspace) {
        fragmentShader = fragmentShader.replace(
          '#include <colorspace_fragment>',
          '#include <colorspace_fragment>\nif (uAshfoxObservationSrgb) gl_FragColor = sRGBTransferOETF(gl_FragColor);',
        );
      }
      if (hasFog) {
        fragmentShader = fragmentShader.replace(
          '#include <fog_fragment>',
          OBSERVATION_FOG_FRAGMENT,
        );
      }
      shader.fragmentShader = 'uniform bool uAshfoxObservationSrgb;\n' + fragmentShader;
    };
    material.onBeforeCompile = wrapped;
    material.customProgramCacheKey = () => `${key}|observation-output`;
    material.needsUpdate = true;
    this.bound.set(material, wrapped);
  }

  bindRoot(root: THREE.Object3D): void {
    root.traverse((object) => {
      if (!(
        object instanceof THREE.Mesh ||
        object instanceof THREE.Line ||
        object instanceof THREE.Points ||
        object instanceof THREE.Sprite
      ))
        return;
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        this.bind(material);
      }
    });
  }

  renderTransparent(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    this.srgb.value = true;
    const outputColorSpace = renderer.outputColorSpace;
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    try {
      renderer.render(scene, camera);
    } finally {
      renderer.outputColorSpace = outputColorSpace;
      this.srgb.value = false;
    }
  }
}

export const drawTransparentWorld = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  water: ReturnType<typeof mountAshfoxWorldWater> | undefined,
  output: ObservationOutput,
): void => {
  water?.renderReflection(renderer, scene, camera);
  const sky = scene.getObjectByName('ashfoxWorldSky');
  if (sky) sky.visible = false;
  // Only the background is transparent. Foreground materials still need USE_FOG.
  renderer.setClearColor(0x000000, 0);
  camera.layers.enable(2);
  try {
    output.renderTransparent(renderer, scene, camera);
  } finally {
    camera.layers.disable(2);
    if (sky) sky.visible = true;
  }
};
