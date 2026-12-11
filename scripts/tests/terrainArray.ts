import * as THREE from 'three';

export const requireArrayBinding = (
  shader: Parameters<THREE.Material['onBeforeCompile']>[0],
  name: string,
): void => {
  const array = shader.uniforms.uAshfoxTerrainBaseArr?.value;
  if (
    !(array instanceof THREE.DataArrayTexture) ||
    array.colorSpace !== THREE.SRGBColorSpace ||
    !/\btextureGrad\s*\(\s*uAshfoxTerrainBaseArr\s*,/.test(shader.fragmentShader)
  ) {
    throw new Error(`${name} has no active terrain array shader`);
  }
};
