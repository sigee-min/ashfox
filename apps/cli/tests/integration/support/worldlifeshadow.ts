import * as THREE from 'three';
import { LifeCast, LifeWalker } from '../../../../../library/sdk/three/adapters/v185';

const SIDE = 96;

const readSilhouette = (
  renderer: THREE.WebGLRenderer,
  target: THREE.WebGLRenderTarget,
  scene: THREE.Scene,
  camera: THREE.Camera,
  material: THREE.Material | null,
): Uint8Array => {
  scene.overrideMaterial = material;
  renderer.render(scene, camera);
  const rgba = new Uint8Array(SIDE * SIDE * 4);
  renderer.readRenderTargetPixels(target, 0, 0, SIDE, SIDE, rgba);
  return Uint8Array.from({ length: SIDE * SIDE }, (_, i) =>
    rgba.subarray(i * 4, i * 4 + 4).some(Boolean) ? 1 : 0,
  );
};

const difference = (a: Uint8Array, b: Uint8Array): number =>
  a.reduce((sum, pixel, i) => sum + Number(pixel !== b[i]), 0);

/** Compare the actual rasterized animal silhouette with its directional shadow caster. */
export const auditLifeShadow = (): void => {
  const walker = new LifeWalker('capture_cow', 'cow', [
    {
      stages: ['noon'],
      points: [
        [0, 0, 0],
        [0, 0, 0.2],
        [0, 0, 0],
      ],
      stops: [{ at: 0, activity: 'forage', facingDeg: 90, dwellS: 300 }],
    },
  ]);
  walker.step({ dt: 0, stage: 'noon', snap: true });
  if (walker.activity !== 'forage') throw new Error('Shadow fixture is not foraging');

  const cast = new LifeCast([walker]);
  const body = cast.meshes[0]!;
  const scene = new THREE.Scene();
  scene.add(body, new THREE.AmbientLight(0xffffff, 1));
  const renderer = new THREE.WebGLRenderer({ alpha: true });
  const target = new THREE.WebGLRenderTarget(SIDE, SIDE);
  renderer.setClearColor(0, 0);
  renderer.setRenderTarget(target);
  const camera = new THREE.OrthographicCamera(-1.8, 1.8, 1.8, -1.8, 0.1, 12);
  camera.position.set(3, 2, 5);
  camera.lookAt(0, 0.6, 0);

  const frame = (elapsed: number): Uint8Array => {
    cast.draw(elapsed, undefined, 20);
    const visible = readSilhouette(renderer, target, scene, camera, null);
    const shadow = readSilhouette(renderer, target, scene, camera, body.customDepthMaterial!);
    if (difference(visible, shadow) > 3) throw new Error('Visible and shadow silhouettes differ');
    if (!visible.some(Boolean)) throw new Error('Visible animal silhouette is empty');
    return shadow;
  };

  try {
    const head = frame(0);
    const grazing = frame(Math.PI / 10);
    if (difference(head, grazing) < 4) throw new Error('Foraging lean is absent from the shadow');
  } finally {
    renderer.setRenderTarget(null);
    target.dispose();
    cast.dispose();
    renderer.dispose();
  }
};
