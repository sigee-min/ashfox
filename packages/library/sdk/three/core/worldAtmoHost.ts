import * as THREE from 'three';

const acquireHostState = (r: THREE.WebGLRenderer) => {
  const toneMapping = r.toneMapping;
  // Direct canvas draws need the camera gain before sRGB. Linear targets use the forward shader.
  if (toneMapping === THREE.NoToneMapping) r.toneMapping = THREE.LinearToneMapping;
  return {
    toneMapping,
    exposure: r.toneMappingExposure,
    clearColor: r.getClearColor(new THREE.Color()),
    clearAlpha: r.getClearAlpha(),
  };
};

const restoreHostState = (r: THREE.WebGLRenderer, s: ReturnType<typeof acquireHostState>): void => {
  r.toneMapping = s.toneMapping;
  r.toneMappingExposure = s.exposure;
  r.setClearColor(s.clearColor, s.clearAlpha);
};

export { acquireHostState, restoreHostState };
