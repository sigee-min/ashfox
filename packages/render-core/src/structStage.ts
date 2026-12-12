import * as THREE from 'three';

import type { StructureProduct } from '@ashfox/engine-core';

type PlayableMeta = StructureProduct['playableMeta'];

const MAX_POINT_LIGHTS = 16;

/**
 * Adds bounded point lights from compiled light metadata plus an optional interior fill.
 */
export const appendWarmPointLights = (
  root: THREE.Group,
  playableMeta: PlayableMeta,
  options: {
    readonly twilight?: boolean;
    readonly interiorFill?: boolean;
    readonly clipY?: number;
  },
): void => {
  const scale = options.twilight ? 2.8 : options.interiorFill ? 1.65 : 1.15;
  const filtered = playableMeta.lights
    .filter((l) => options.clipY === undefined || l.position[1] < options.clipY + 0.5)
    .slice(0, MAX_POINT_LIGHTS);
  for (const light of filtered) {
    const point = new THREE.PointLight(
      light.color,
      Math.max(1.5, light.intensity) * scale,
      Math.max(6, light.radius),
      1.4,
    );
    point.position.set(light.position[0], light.position[1], light.position[2]);
    root.add(point);
  }
  if (options.interiorFill) {
    root.add(new THREE.HemisphereLight('#ffe5c2', '#4c3e34', 0.95));
  }
};
