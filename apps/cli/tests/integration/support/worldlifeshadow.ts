import * as THREE from 'three';
import { LifeCast, LifeWalker } from '../../../../../library/sdk/three/v185/worldLifeCast';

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

/** Compare the actual rasterized resident silhouette with its directional shadow caster. */
export const auditLifeShadow = (): void => {
  const walker = new LifeWalker('capture_guard', 'guard', [
    {
      stages: ['noon'],
      points: [
        [0, 0, 0.8],
        [0, 0, 1],
        [0, 0, 0.8],
      ],
      stops: [{ at: 0, activity: 'sit', facingDeg: 0, dwellS: 300, seat: [0, 0.5, 0] }],
    },
  ]);
  walker.step({ dt: 0, stage: 'noon', snap: true });
  if (walker.sit !== 1) throw new Error('Shadow fixture is not seated');

  const cast = new LifeCast([walker]);
  const person = cast.meshes[0]!;
  const scene = new THREE.Scene();
  scene.add(person, new THREE.AmbientLight(0xffffff, 1));
  const renderer = new THREE.WebGLRenderer({ alpha: true });
  const target = new THREE.WebGLRenderTarget(SIDE, SIDE);
  renderer.setClearColor(0, 0);
  renderer.setRenderTarget(target);
  const camera = new THREE.OrthographicCamera(-1.8, 1.8, 1.8, -1.8, 0.1, 12);
  camera.position.set(3, 2, 5);
  camera.lookAt(0, 0.9, 0.3);

  const frame = (lanternLevel: number): Uint8Array => {
    cast.draw(0, undefined, 20, lanternLevel);
    const visible = readSilhouette(renderer, target, scene, camera, null);
    const shadow = readSilhouette(renderer, target, scene, camera, person.customDepthMaterial!);
    if (difference(visible, shadow) > 3) throw new Error('Visible and shadow silhouettes differ');
    if (!visible.some(Boolean)) throw new Error('Visible resident silhouette is empty');
    return shadow;
  };

  try {
    const day = frame(0);
    const night = frame(1);
    if (difference(day, night) < 4) throw new Error('Night lantern is absent from the shadow');
    walker.sit = 0;
    walker.visualPosition.copy(walker.position);
    if (difference(night, frame(1)) < 20) throw new Error('Sitting leaves a standing shadow');
  } finally {
    renderer.setRenderTarget(null);
    target.dispose();
    cast.dispose();
    renderer.dispose();
  }
};
