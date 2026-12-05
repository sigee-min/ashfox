import { WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_WATER_TUNING;
const f = formatShaderFloat;

export interface PlanarReflPose {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}

/**
 * Computes the mirrored virtual camera pose across horizontal plane `y = waterY`
 * using a standard right-handed lookAt basis (reflected position, look target, and up).
 */
export const computeReflectedCameraPose = (
  camPos: readonly [number, number, number],
  camForward: readonly [number, number, number],
  camUp: readonly [number, number, number],
  waterY: number,
): PlanarReflPose => {
  const py = 2 * waterY - camPos[1];
  const tx = camPos[0] + camForward[0];
  const ty = 2 * waterY - (camPos[1] + camForward[1]);
  const tz = camPos[2] + camForward[2];
  return {
    position: [camPos[0], py, camPos[2]],
    target: [tx, ty, tz],
    up: [camUp[0], -camUp[1], camUp[2]],
  };
};

/**
 * Applies Lengyel's oblique near-plane clipping to a column-major 4x4 perspective projection matrix
 * so geometry below `y = waterY` is clipped cleanly during planar reflection rendering.
 */
export const applyObliqueClipToProjArray = (
  m: number[] | Float32Array,
  viewPlane: readonly [number, number, number, number],
  clipBias = 0,
): boolean => {
  const [cx, cy, cz, cw] = viewPlane;
  const p0 = m[0]!;
  const p5 = m[5]!;
  const p14 = m[14]!;
  if (Math.abs(p0) < 1e-8 || Math.abs(p5) < 1e-8 || Math.abs(p14) < 1e-8) return false;
  const qx = (Math.sign(cx) + m[8]!) / p0;
  const qy = (Math.sign(cy) + m[9]!) / p5;
  const qz = -1;
  const qw = (1 + m[10]!) / p14;
  const dot = cx * qx + cy * qy + cz * qz + cw * qw;
  if (!Number.isFinite(dot) || Math.abs(dot) < 1e-5) return false;
  const scale = 2.0 / dot;
  m[2] = cx * scale;
  m[6] = cy * scale;
  m[10] = cz * scale + 1.0 - clipBias;
  m[14] = cw * scale;
  return true;
};

/**
 * Smooth `[0, 1]` underwater transition factor across `y = waterY` when the camera
 * lies horizontally within a submerged water column.
 */
export const computeUnderwaterBlend = (
  camY: number,
  waterY: number,
  inWaterColumn: boolean,
): number => {
  if (!inWaterColumn) return 0;
  const edge0 = waterY + 0.08;
  const edge1 = waterY - 0.12;
  const t = Math.max(0, Math.min(1, (camY - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

export const THREE_WORLD_WATER_PLANAR_HELPERS = [
  'interface AshfoxWaterQuad { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number; readonly y: number; }',
  'interface AshfoxPlanarWaterController {',
  '  refreshMeshes(meshes: Set<THREE.Mesh>, seaLevel?: number): void;',
  '  updateUnderwater(scene: THREE.Scene, camera: THREE.Camera | undefined, mats: Set<THREE.ShaderMaterial>, uwClarity: number): number;',
  '  renderReflection(renderer: THREE.WebGLRenderer | undefined, scene: THREE.Scene, camera: THREE.Camera | undefined, mats: Set<THREE.ShaderMaterial>, meshes: Set<THREE.Mesh>): void;',
  '  restoreFog(scene: THREE.Scene): void;',
  '  dispose(scene: THREE.Scene): void;',
  '}',
  'const ASHFOX_BIAS_MAT = new THREE.Matrix4().set(0.5,0,0,0.5, 0,0.5,0,0.5, 0,0,0.5,0.5, 0,0,0,1);',
  'const ASHFOX_REFL_CLIP_BIAS = ' + f(T.planarClipBiasM) + ';',
  'function collectWaterQuadsFromMeshes(meshes: Set<THREE.Mesh>): AshfoxWaterQuad[] {',
  '  const quads: AshfoxWaterQuad[] = [];',
  '  const v0 = new THREE.Vector3(); const v1 = new THREE.Vector3(); const v2 = new THREE.Vector3();',
  '  const e1 = new THREE.Vector3(); const e2 = new THREE.Vector3(); const n = new THREE.Vector3();',
  '  for (const mesh of meshes) {',
  '    const pos = mesh.geometry?.getAttribute("position"); if (!pos) continue;',
  '    mesh.updateWorldMatrix(true, false); const mw = mesh.matrixWorld;',
  '    const idx = mesh.geometry.index; const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);',
  '    for (let t = 0; t < triCount; t++) {',
  '      const i0 = idx ? idx.getX(t * 3) : t * 3; const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1; const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;',
  '      v0.fromBufferAttribute(pos, i0).applyMatrix4(mw); v1.fromBufferAttribute(pos, i1).applyMatrix4(mw); v2.fromBufferAttribute(pos, i2).applyMatrix4(mw);',
  '      e1.subVectors(v1, v0); e2.subVectors(v2, v0); n.crossVectors(e1, e2);',
  '      const len = n.length(); if (len < 1e-6 || Math.abs(n.y / len) < 0.75) continue;',
  '      quads.push({ minX: Math.min(v0.x, v1.x, v2.x), maxX: Math.max(v0.x, v1.x, v2.x), minZ: Math.min(v0.z, v1.z, v2.z), maxZ: Math.max(v0.z, v1.z, v2.z), y: (v0.y + v1.y + v2.y) / 3 });',
  '    }',
  '  }',
  '  return quads;',
  '}',
  'function resolveCameraWaterSample(quads: readonly AshfoxWaterQuad[], camPos: THREE.Vector3, lookDir: THREE.Vector3, fallbackY: number, prevReflY?: number): { readonly waterY: number; readonly submerged: boolean; readonly uwY: number; readonly hasBelow: boolean } {',
  '  if (quads.length === 0) return { waterY: fallbackY, submerged: false, uwY: fallbackY, hasBelow: false };',
  '  const probeX = camPos.x + lookDir.x * 16; const probeZ = camPos.z + lookDir.z * 16;',
  '  let bestScore = Infinity; let bestY = fallbackY; let hasBelow = false; let uwY = fallbackY; let submerged = false;',
  '  for (const q of quads) {',
  '    if (camPos.x >= q.minX && camPos.x <= q.maxX && camPos.z >= q.minZ && camPos.z <= q.maxZ && camPos.y < q.y + 0.08) {',
  '      if (!submerged || q.y < uwY) { submerged = true; uwY = q.y; }',
  '    }',
  '    if (q.y >= camPos.y - 0.05) continue;',
  '    hasBelow = true;',
  '    const area = Math.max(0.25, (q.maxX - q.minX) * (q.maxZ - q.minZ));',
  '    const dx = Math.max(q.minX - probeX, 0, probeX - q.maxX); const dz = Math.max(q.minZ - probeZ, 0, probeZ - q.maxZ);',
  '    const score = (dx * dx + dz * dz + 1.0) / Math.sqrt(area);',
  '    if (score < bestScore) { bestScore = score; bestY = q.y; }',
  '  }',
  '  if (hasBelow && prevReflY !== undefined && Math.abs(bestY - prevReflY) <= 0.15) bestY = prevReflY;',
  '  return { waterY: submerged ? uwY : bestY, submerged, uwY, hasBelow };',
  '}',
  'function createAshfoxPlanarWaterController(): AshfoxPlanarWaterController {',
  '  let quads: AshfoxWaterQuad[] = []; let seaFallback = 0;',
  '  let reflRT: THREE.WebGLRenderTarget | null = null; let rtW = 0; let rtH = 0; let lastWaterY: number | undefined;',
  '  const reflCam = new THREE.PerspectiveCamera();',
  '  const reflMatrix = new THREE.Matrix4(); const size = new THREE.Vector2();',
  '  const camPos = new THREE.Vector3(); const camFwd = new THREE.Vector3(); const camUp = new THREE.Vector3();',
  '  const clipPlane = new THREE.Plane(); const worldUp = new THREE.Vector3(0, 1, 0);',
  '  const planePt = new THREE.Vector3(); const uwColor = new THREE.Color(' +
    T.underwaterTint.map(f).join(', ') +
    ');',
  '  let savedFog: THREE.Scene["fog"] | undefined; let uwFog: THREE.FogExp2 | null = null;',
  '  const ensureRT = (renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget => {',
  '    renderer.getSize(size); const pr = renderer.getPixelRatio();',
  '    const w = Math.max(2, Math.floor(size.x * pr * 0.5)); const h = Math.max(2, Math.floor(size.y * pr * 0.5));',
  '    if (reflRT && rtW === w && rtH === h) return reflRT;',
  '    reflRT?.dispose(); rtW = w; rtH = h;',
  '    const type = renderer.capabilities.isWebGL2 ? THREE.HalfFloatType : THREE.UnsignedByteType;',
  '    reflRT = new THREE.WebGLRenderTarget(w, h, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, type, depthBuffer: true, generateMipmaps: false });',
  '    return reflRT;',
  '  };',
  '  const restoreFog = (scene: THREE.Scene): void => {',
  '    if (savedFog !== undefined) { scene.fog = savedFog; savedFog = undefined; }',
  '  };',
  '  const updateUnderwater = (scene: THREE.Scene, camera: THREE.Camera | undefined, mats: Set<THREE.ShaderMaterial>, uwClarity: number): number => {',
  '    if (!camera) return 0;',
  '    camera.getWorldPosition(camPos); camera.getWorldDirection(camFwd);',
  '    const sample = resolveCameraWaterSample(quads, camPos, camFwd, seaFallback);',
  '    const t = sample.submerged ? Math.max(0, Math.min(1, (sample.uwY + 0.08 - camPos.y) / 0.2)) : 0;',
  '    const uw = t * t * (3 - 2 * t);',
  '    for (const m of mats) { m.uniforms.uIsUnderwater!.value = uw; m.uniforms.uWaterY!.value = sample.waterY; }',
  '    if (uw > 0.01) {',
  '      if (savedFog === undefined) savedFog = scene.fog;',
  '      const baseCol = savedFog && "color" in savedFog ? savedFog.color : uwColor;',
  '      const baseDen = savedFog && savedFog instanceof THREE.FogExp2 ? savedFog.density : 0.0012;',
  '      const targetDen = 0.075 - Math.max(0, Math.min(1, uwClarity)) * 0.045;',
  '      if (!uwFog) uwFog = new THREE.FogExp2(uwColor.clone(), targetDen);',
  '      uwFog.color.copy(baseCol).lerp(uwColor, uw);',
  '      uwFog.density = baseDen + (targetDen - baseDen) * uw;',
  '      scene.fog = uwFog;',
  '    } else { restoreFog(scene); }',
  '    return uw;',
  '  };',
  '  const renderReflection = (renderer: THREE.WebGLRenderer | undefined, scene: THREE.Scene, camera: THREE.Camera | undefined, mats: Set<THREE.ShaderMaterial>, meshes: Set<THREE.Mesh>): void => {',
  '    if (!renderer || !camera || meshes.size === 0) { for (const m of mats) m.uniforms.uHasPlanarRefl!.value = 0; return; }',
  '    camera.getWorldPosition(camPos); camera.getWorldDirection(camFwd);',
  '    const sample = resolveCameraWaterSample(quads, camPos, camFwd, seaFallback, lastWaterY);',
  '    if (!sample.hasBelow || sample.submerged || camPos.y < sample.waterY + 0.02) { for (const m of mats) m.uniforms.uHasPlanarRefl!.value = 0; return; }',
  '    lastWaterY = sample.waterY;',
  '    const pCam = camera as THREE.PerspectiveCamera;',
  '    if (pCam.isPerspectiveCamera) { reflCam.fov = pCam.fov; reflCam.aspect = pCam.aspect; reflCam.near = pCam.near; reflCam.far = pCam.far; reflCam.zoom = pCam.zoom; }',
  '    reflCam.projectionMatrix.copy(camera.projectionMatrix);',
  '    camUp.copy(camera.up).applyQuaternion(camera.getWorldQuaternion(new THREE.Quaternion()));',
  '    reflCam.position.set(camPos.x, 2 * sample.waterY - camPos.y, camPos.z);',
  '    reflCam.up.set(camUp.x, -camUp.y, camUp.z);',
  '    reflCam.lookAt(camPos.x + camFwd.x, 2 * sample.waterY - (camPos.y + camFwd.y), camPos.z + camFwd.z);',
  '    reflCam.updateMatrixWorld(true);',
  '    planePt.set(0, sample.waterY - ASHFOX_REFL_CLIP_BIAS, 0);',
  '    clipPlane.setFromNormalAndCoplanarPoint(worldUp, planePt).applyMatrix4(reflCam.matrixWorldInverse);',
  '    const pm = reflCam.projectionMatrix.elements;',
  '    const cx = clipPlane.normal.x; const cy = clipPlane.normal.y; const cz = clipPlane.normal.z; const cw = clipPlane.constant;',
  '    const qx = (Math.sign(cx) + pm[8]!) / pm[0]!; const qy = (Math.sign(cy) + pm[9]!) / pm[5]!;',
  '    const qw = (1 + pm[10]!) / pm[14]!; const dot = cx * qx + cy * qy - cz + cw * qw;',
  '    if (Math.abs(dot) > 1e-5 && Number.isFinite(dot)) { const s = 2 / dot; pm[2] = cx * s; pm[6] = cy * s; pm[10] = cz * s + 1; pm[14] = cw * s; }',
  '    reflMatrix.copy(ASHFOX_BIAS_MAT).multiply(reflCam.projectionMatrix).multiply(reflCam.matrixWorldInverse);',
  '    const firstPass = reflRT === null; const rt = ensureRT(renderer); const vis = new Map<THREE.Mesh, boolean>();',
  '    for (const m of meshes) { vis.set(m, m.visible); m.visible = false; }',
  '    const sky = scene.getObjectByName("ashfoxWorldSky"); const skyPos = sky ? sky.position.clone() : null;',
  '    if (sky) sky.position.copy(reflCam.position);',
  '    const prevRT = renderer.getRenderTarget(); const prevXr = renderer.xr.enabled; const prevSh = renderer.shadowMap.autoUpdate;',
  '    renderer.xr.enabled = false; if (!firstPass) renderer.shadowMap.autoUpdate = false;',
  '    try {',
  '      renderer.setRenderTarget(rt); renderer.clear(); renderer.render(scene, reflCam);',
  '    } finally {',
  '      renderer.setRenderTarget(prevRT); renderer.xr.enabled = prevXr; renderer.shadowMap.autoUpdate = prevSh;',
  '      for (const [m, v] of vis) m.visible = v;',
  '      if (sky && skyPos) sky.position.copy(skyPos);',
  '    }',
  '    for (const m of mats) { m.uniforms.uPlanarReflMap!.value = rt.texture; m.uniforms.uHasPlanarRefl!.value = 1; (m.uniforms.uReflMatrix!.value as THREE.Matrix4).copy(reflMatrix); m.uniforms.uWaterY!.value = sample.waterY; }',
  '  };',
  '  return {',
  '    refreshMeshes(meshes, seaLevel = 0) { seaFallback = seaLevel; quads = collectWaterQuadsFromMeshes(meshes); lastWaterY = undefined; },',
  '    updateUnderwater, renderReflection, restoreFog,',
  '    dispose(scene) { restoreFog(scene); reflRT?.dispose(); reflRT = null; quads = []; },',
  '  };',
  '}',
].join('\n');
