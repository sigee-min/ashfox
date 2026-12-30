import * as THREE from 'three';
import type { SpatialWorld } from './spatial/world';

export type CameraMediumSample = ReturnType<SpatialWorld['mediumAt']>;
export function createWaterMedium() {
  return {
    uAshfoxUnderwater: { value: 0 },
    uAshfoxWaterCapture: { value: false },
    uAshfoxWaterExtinction: { value: new THREE.Vector3() },
    uAshfoxWaterScatter: { value: new THREE.Vector3() },
  };
}

type WaterMedium = ReturnType<typeof createWaterMedium>;

export function sceneWaterMedium(scene: THREE.Scene): WaterMedium | undefined {
  return scene.userData.__ashfoxWaterMedium;
}

export function bindWaterMedium(u: Record<string, THREE.IUniform>, medium?: WaterMedium) {
  u.uAshfoxUnderwater!.value = medium?.uAshfoxUnderwater.value ?? 0;
  if (!medium) return;
  u.uAshfoxWaterCapture!.value = medium.uAshfoxWaterCapture.value;
  u.uAshfoxWaterExtinction!.value = medium.uAshfoxWaterExtinction.value;
  u.uAshfoxWaterScatter!.value = medium.uAshfoxWaterScatter.value;
}

function updateWaterMedium(medium: WaterMedium, body: number, u: Record<string, THREE.IUniform>) {
  const ext: THREE.Vector4 = u.uBodyAbsorb!.value[body];
  const albedo: THREE.Vector4 = u.uBodyShallow!.value[body];
  const sky: THREE.Color = u.uSkyIrradiance!.value;
  const sun: THREE.Color = u.uSunColor!.value;
  const emission: THREE.Vector4 = u.uBodyEmission!.value[body];
  const diffuse = 1 - u.uCameraSubterraneanFactor!.value;
  const cosine = Math.max(0, u.uSunDir!.value.y);
  medium.uAshfoxWaterExtinction.value.set(ext.x, ext.y, ext.z);
  medium.uAshfoxWaterScatter.value.set(
    emission.x + albedo.x * (sky.r * diffuse + sun.r * cosine),
    emission.y + albedo.y * (sky.g * diffuse + sun.g * cosine),
    emission.z + albedo.z * (sky.b * diffuse + sun.b * cosine),
  );
}

export function createAshfoxUnderwaterController(sampleAt?: () => CameraMediumSample) {
  let owner: THREE.Scene | null = null;
  const releaseOwner = (mats?: Set<THREE.ShaderMaterial>): void => {
    if (mats) for (const m of mats) m.uniforms.uAshfoxUnderwater!.value = 0;
    if (!owner) return;
    const medium = sceneWaterMedium(owner);
    if (medium) medium.uAshfoxUnderwater.value = 0;
    delete owner.userData.__ashfoxWaterMedium;
    owner.userData.__ashfoxUnderwater = 0;
    owner = null;
  };

  return {
    updateUnderwater(
      scene: THREE.Scene | null,
      camera: THREE.Camera | undefined,
      mats: Set<THREE.ShaderMaterial>,
    ) {
      if (!scene || !camera) {
        if (owner && owner !== scene) releaseOwner(mats);
        return 0;
      }
      const sample = sampleAt?.();
      const uwBlend = sample?.weight ?? 0;
      if (owner && owner !== scene) releaseOwner();
      const source = mats.values().next().value;
      // Contact remains continuous for callers. Optical paths use the side
      // containing the eye, with the dry side owning the exact plane.
      if (sample?.medium && sample.state === 'submerged' && source) {
        owner = scene;
        const medium: WaterMedium =
          scene.userData.__ashfoxAerial ?? sceneWaterMedium(scene) ?? createWaterMedium();
        scene.userData.__ashfoxWaterMedium = medium;
        medium.uAshfoxUnderwater.value = 1;
        updateWaterMedium(medium, sample.medium.body, source.uniforms);
        for (const m of mats) bindWaterMedium(m.uniforms, medium);
      } else releaseOwner(mats);
      return uwBlend;
    },
    dispose(_scene?: THREE.Scene | null) {
      releaseOwner();
    },
  };
}
