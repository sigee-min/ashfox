import * as THREE from 'three';
import {
  WORLD_WATER_TUNING,
  patchThreePomShaderSource,
} from '@ashfox/engine-core/exports/worldSdk';

/** Resolves an optional height map texture (`heightPng`) for a terrain/world material. */
const resolveWorldHeightMap = (
  std: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
): THREE.Texture | null => {
  const ud = std.userData as
    { ashfoxHeightMap?: THREE.Texture; heightPng?: THREE.Texture } | undefined;
  if (ud?.ashfoxHeightMap instanceof THREE.Texture) return ud.ashfoxHeightMap;
  if (ud?.heightPng instanceof THREE.Texture) return ud.heightPng;
  if (std.displacementMap) return std.displacementMap;
  if (std.bumpMap) return std.bumpMap;
  const rootTex = (worldRoot?.userData as { terrainHeightMap?: THREE.Texture } | undefined)
    ?.terrainHeightMap;
  return rootTex instanceof THREE.Texture && /terrain/i.test(std.name) ? rootTex : null;
};

/** Injects distance-faded POM (`0-18m`) uniforms and GLSL when a height map is present. */
const injectWorldPomShader = (
  shader: THREE.WebGLProgramParametersWithUniforms,
  heightTex: THREE.Texture | null,
): void => {
  if (!heightTex) return;
  shader.uniforms.uAshfoxHeightMap = { value: heightTex };
  shader.uniforms.uAshfoxHasHeightMap = { value: 1 };
  shader.uniforms.uAshfoxPomScale = { value: WORLD_WATER_TUNING.pomHeightScale };
  shader.uniforms.uAshfoxPomFadeStart = { value: WORLD_WATER_TUNING.pomFadeStartM };
  shader.uniforms.uAshfoxPomFadeEnd = { value: WORLD_WATER_TUNING.pomFadeEndM };
  shader.fragmentShader = patchThreePomShaderSource(shader.fragmentShader);
};

/**
 * Attaches distance-faded POM (`0-18m`) to `mat` when it carries a height map (`heightPng`).
 * Leaves materials without height maps untouched.
 */
const bindWorldMaterialPom = (mat: THREE.Material, worldRoot: THREE.Object3D | null): void => {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.name === 'world_water') return;
  const heightTex = resolveWorldHeightMap(std, worldRoot);
  if (!heightTex) return;
  const ud = std.userData as Record<string, unknown>;
  if (ud.__ashfoxPomTex === heightTex) return;
  const prevCompile = std.onBeforeCompile;
  const prevKey = std.customProgramCacheKey;
  std.customProgramCacheKey = () => `${prevKey ? prevKey.call(std) : ''}|pom`;
  std.onBeforeCompile = (shader, r) => {
    if (prevCompile) prevCompile.call(std, shader, r);
    injectWorldPomShader(shader, heightTex);
  };
  ud.__ashfoxPomTex = heightTex;
  std.needsUpdate = true;
};

/** Traverses `root` and binds distance-faded POM (`0-18m`) on any material carrying a height map. */
export const bindWorldRootPom = (
  root: THREE.Object3D,
  worldRoot: THREE.Object3D | null = root,
): void => {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (m && m.blending !== THREE.AdditiveBlending) bindWorldMaterialPom(m, worldRoot);
    }
  });
};
