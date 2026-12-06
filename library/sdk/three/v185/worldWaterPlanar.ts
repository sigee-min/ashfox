import * as THREE from 'three';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  SDK_DEFAULT_WATER_TUNING,
  type AshfoxWaterTuningSpec,
} from './tuning';
import {
  ASHFOX_POM_ENABLE_UNIFORM,
  applyObliqueClipToProjArray,
  computeReflectedCameraPose,
  computeUnderwaterBlend,
} from './worldWaterMath';

export interface AshfoxWaterQuad {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly y: number;
}

export interface AshfoxWaterMeshEntry {
  readonly mesh: THREE.Mesh;
  readonly bounds: THREE.Box3;
  readonly quads: readonly AshfoxWaterQuad[];
}

export interface AshfoxWaterCameraSample {
  readonly waterY: number;
  readonly submerged: boolean;
  readonly uwY: number;
  readonly hasBelow: boolean;
}

export interface AshfoxPlanarWaterController {
  refreshMeshes(meshes: Set<THREE.Mesh>, seaLevel?: number): void;
  updateUnderwater(
    scene: THREE.Scene,
    camera: THREE.Camera | undefined,
    mats: Set<THREE.ShaderMaterial>,
    uwClarity: number,
  ): number;
  renderReflection(
    renderer: THREE.WebGLRenderer | undefined,
    scene: THREE.Scene,
    camera: THREE.Camera | undefined,
    mats: Set<THREE.ShaderMaterial>,
    meshes: Set<THREE.Mesh>,
  ): void;
  restoreFog(scene: THREE.Scene): void;
  dispose(scene: THREE.Scene): void;
}

const ASHFOX_BIAS_MAT = new THREE.Matrix4().makeScale(0.5, 0.5, 0.5).setPosition(0.5, 0.5, 0.5);

export function isAshfoxObjectVisible(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (!cur.visible) return false;
  }
  return true;
}

export function collectWaterEntriesFromMeshes(meshes: Iterable<THREE.Mesh>): {
  readonly entries: AshfoxWaterMeshEntry[];
  readonly quads: AshfoxWaterQuad[];
} {
  const entries: AshfoxWaterMeshEntry[] = [];
  const allQuads: AshfoxWaterQuad[] = [];
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (const mesh of meshes) {
    mesh.updateWorldMatrix(true, false);
    const mw = mesh.matrixWorld;
    const bounds = new THREE.Box3().setFromObject(mesh);
    const quads: AshfoxWaterQuad[] = [];
    const pos = mesh.geometry?.getAttribute('position');
    if (pos) {
      const idx = mesh.geometry.index;
      const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
      for (let t = 0; t < triCount; t += 1) {
        const i0 = idx ? idx.getX(t * 3) : t * 3;
        const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
        v0.fromBufferAttribute(pos, i0).applyMatrix4(mw);
        v1.fromBufferAttribute(pos, i1).applyMatrix4(mw);
        v2.fromBufferAttribute(pos, i2).applyMatrix4(mw);
        e1.subVectors(v1, v0);
        e2.subVectors(v2, v0);
        n.crossVectors(e1, e2);
        const len = n.length();
        if (len < 1e-6 || Math.abs(n.y / len) < 0.75) continue;
        const q: AshfoxWaterQuad = {
          minX: Math.min(v0.x, v1.x, v2.x),
          maxX: Math.max(v0.x, v1.x, v2.x),
          minZ: Math.min(v0.z, v1.z, v2.z),
          maxZ: Math.max(v0.z, v1.z, v2.z),
          y: (v0.y + v1.y + v2.y) / 3,
        };
        quads.push(q);
        allQuads.push(q);
      }
    }
    entries.push({ mesh, bounds, quads });
  }
  return { entries, quads: allQuads };
}

export function resolveCameraWaterSample(
  quads: readonly AshfoxWaterQuad[],
  camPos: THREE.Vector3,
  lookDir: THREE.Vector3,
  fallbackY: number,
  prevReflY?: number,
  submergedQuads: readonly AshfoxWaterQuad[] = quads,
): AshfoxWaterCameraSample {
  let uwY = fallbackY;
  let submerged = false;
  for (const q of submergedQuads) {
    if (
      camPos.x >= q.minX &&
      camPos.x <= q.maxX &&
      camPos.z >= q.minZ &&
      camPos.z <= q.maxZ &&
      camPos.y < q.y + 0.08
    ) {
      if (!submerged || q.y < uwY) {
        submerged = true;
        uwY = q.y;
      }
    }
  }
  if (quads.length === 0) return { waterY: submerged ? uwY : fallbackY, submerged, uwY, hasBelow: false };
  const probeX = camPos.x + lookDir.x * 16;
  const probeZ = camPos.z + lookDir.z * 16;
  let bestScore = Infinity;
  let bestY = fallbackY;
  let hasBelow = false;
  for (const q of quads) {
    if (q.y >= camPos.y - 0.05) continue;
    hasBelow = true;
    const area = Math.max(0.25, (q.maxX - q.minX) * (q.maxZ - q.minZ));
    const dx = Math.max(q.minX - probeX, 0, probeX - q.maxX);
    const dz = Math.max(q.minZ - probeZ, 0, probeZ - q.maxZ);
    const score = (dx * dx + dz * dz + 1.0) / Math.sqrt(area);
    if (score < bestScore) {
      bestScore = score;
      bestY = q.y;
    }
  }
  if (hasBelow && prevReflY !== undefined && Math.abs(bestY - prevReflY) <= 0.15) {
    bestY = prevReflY;
  }
  return { waterY: submerged ? uwY : bestY, submerged, uwY, hasBelow };
}

function setupMirroredCamera(
  reflCam: THREE.PerspectiveCamera,
  camera: THREE.Camera,
  camPos: THREE.Vector3,
  camFwd: THREE.Vector3,
  camUp: THREE.Vector3,
  waterY: number,
  tuning: AshfoxWaterTuningSpec,
  reflMatrix: THREE.Matrix4,
): void {
  const pCam = camera as THREE.PerspectiveCamera;
  if (pCam.isPerspectiveCamera) {
    reflCam.fov = pCam.fov;
    reflCam.aspect = pCam.aspect;
    reflCam.near = pCam.near;
    reflCam.far = Math.min(pCam.far, tuning.reflMaxFarM);
    reflCam.zoom = pCam.zoom;
    reflCam.updateProjectionMatrix();
  } else {
    reflCam.projectionMatrix.copy(camera.projectionMatrix);
  }
  reflCam.layers.mask = camera.layers.mask & ~(1 << ASHFOX_REFL_DETAIL_LAYER);
  camUp.copy(camera.up).applyQuaternion(camera.getWorldQuaternion(new THREE.Quaternion()));
  const pose = computeReflectedCameraPose(
    [camPos.x, camPos.y, camPos.z],
    [camFwd.x, camFwd.y, camFwd.z],
    [camUp.x, camUp.y, camUp.z],
    waterY,
  );
  reflCam.position.set(pose.position[0], pose.position[1], pose.position[2]);
  reflCam.up.set(pose.up[0], pose.up[1], pose.up[2]);
  reflCam.lookAt(pose.target[0], pose.target[1], pose.target[2]);
  reflCam.updateMatrixWorld(true);
  const clipPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(0, waterY - tuning.planarClipBiasM, 0),
  );
  clipPlane.applyMatrix4(reflCam.matrixWorldInverse);
  applyObliqueClipToProjArray(reflCam.projectionMatrix.elements, [
    clipPlane.normal.x,
    clipPlane.normal.y,
    clipPlane.normal.z,
    clipPlane.constant,
  ]);
  reflMatrix.copy(ASHFOX_BIAS_MAT).multiply(reflCam.projectionMatrix).multiply(reflCam.matrixWorldInverse);
}

export function createAshfoxPlanarWaterController(
  waterTuning: AshfoxWaterTuningSpec = SDK_DEFAULT_WATER_TUNING,
): AshfoxPlanarWaterController {
  let entries: AshfoxWaterMeshEntry[] = [];
  let quads: AshfoxWaterQuad[] = [];
  let seaFallback = 0;
  let reflRT: THREE.WebGLRenderTarget | null = null;
  let rtW = 0;
  let rtH = 0;
  let lastWaterY: number | undefined;
  const reflCam = new THREE.PerspectiveCamera();
  const reflMatrix = new THREE.Matrix4();
  const projScreenMatrix = new THREE.Matrix4();
  const frustum = new THREE.Frustum();
  const size = new THREE.Vector2();
  const camPos = new THREE.Vector3();
  const camFwd = new THREE.Vector3();
  const camUp = new THREE.Vector3();
  const uwColor = new THREE.Color(
    waterTuning.underwaterTint[0],
    waterTuning.underwaterTint[1],
    waterTuning.underwaterTint[2],
  );
  let savedFog: THREE.Scene['fog'] | undefined;
  let uwFog: THREE.FogExp2 | null = null;
  const ensureRT = (renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget => {
    renderer.getSize(size);
    const pr = renderer.getPixelRatio();
    const wFull = Math.max(1, size.x * pr);
    const hFull = Math.max(1, size.y * pr);
    const scale = Math.min(0.5, waterTuning.reflMaxResolutionPx / Math.max(wFull, hFull));
    const w = Math.max(2, Math.floor(wFull * scale));
    const h = Math.max(2, Math.floor(hFull * scale));
    if (reflRT && rtW === w && rtH === h) return reflRT;
    reflRT?.dispose();
    rtW = w;
    rtH = h;
    const type = renderer.capabilities.isWebGL2 ? THREE.HalfFloatType : THREE.UnsignedByteType;
    reflRT = new THREE.WebGLRenderTarget(w, h, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type,
      depthBuffer: true,
      generateMipmaps: false,
    });
    return reflRT;
  };
  const restoreFog = (scene: THREE.Scene): void => {
    if (savedFog !== undefined) {
      scene.fog = savedFog;
      savedFog = undefined;
    }
  };
  const updateUnderwater: AshfoxPlanarWaterController['updateUnderwater'] = (
    scene,
    camera,
    mats,
    uwClarity,
  ) => {
    if (!camera) return 0;
    camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    camera.getWorldPosition(camPos);
    camera.getWorldDirection(camFwd);
    const sample = resolveCameraWaterSample(quads, camPos, camFwd, seaFallback);
    const uw = computeUnderwaterBlend(camPos.y, sample.uwY, sample.submerged);
    for (const m of mats) {
      m.uniforms.uIsUnderwater!.value = uw;
      m.uniforms.uWaterY!.value = sample.waterY;
    }
    if (uw > 0.01) {
      if (savedFog === undefined) savedFog = scene.fog;
      const baseCol = savedFog && 'color' in savedFog ? savedFog.color : uwColor;
      const baseDen = savedFog && savedFog instanceof THREE.FogExp2 ? savedFog.density : 0.0012;
      const targetDen = 0.075 - Math.max(0, Math.min(1, uwClarity)) * 0.045;
      if (!uwFog) uwFog = new THREE.FogExp2(uwColor.clone(), targetDen);
      uwFog.color.copy(baseCol).lerp(uwColor, uw);
      uwFog.density = baseDen + (targetDen - baseDen) * uw;
      scene.fog = uwFog;
    } else {
      restoreFog(scene);
    }
    return uw;
  };
  const renderReflection: AshfoxPlanarWaterController['renderReflection'] = (
    renderer,
    scene,
    camera,
    mats,
    meshes,
  ) => {
    if (camera) camera.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
    if (!renderer || !camera || meshes.size === 0) {
      for (const m of mats) m.uniforms.uHasPlanarRefl!.value = 0;
      return;
    }
    camera.updateMatrixWorld();
    projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(projScreenMatrix);
    const visibleQuads: AshfoxWaterQuad[] = [];
    for (const entry of entries) {
      if (!isAshfoxObjectVisible(entry.mesh) || !frustum.intersectsBox(entry.bounds)) continue;
      for (const q of entry.quads) visibleQuads.push(q);
    }
    if (visibleQuads.length === 0) {
      for (const m of mats) m.uniforms.uHasPlanarRefl!.value = 0;
      return;
    }
    camera.getWorldPosition(camPos);
    camera.getWorldDirection(camFwd);
    const sample = resolveCameraWaterSample(
      visibleQuads,
      camPos,
      camFwd,
      seaFallback,
      lastWaterY,
      quads,
    );
    if (!sample.hasBelow || sample.submerged || camPos.y < sample.waterY + 0.02) {
      for (const m of mats) m.uniforms.uHasPlanarRefl!.value = 0;
      return;
    }
    lastWaterY = sample.waterY;
    setupMirroredCamera(reflCam, camera, camPos, camFwd, camUp, sample.waterY, waterTuning, reflMatrix);
    const firstPass = reflRT === null;
    const rt = ensureRT(renderer);
    const vis = new Map<THREE.Mesh, boolean>();
    for (const m of meshes) {
      vis.set(m, m.visible);
      m.visible = false;
    }
    const sky = scene.getObjectByName('ashfoxWorldSky');
    const skyPos = sky ? sky.position.clone() : null;
    if (sky) sky.position.copy(reflCam.position);
    const prevRT = renderer.getRenderTarget();
    const prevXr = renderer.xr.enabled;
    const prevSh = renderer.shadowMap.autoUpdate;
    renderer.xr.enabled = false;
    if (!firstPass) renderer.shadowMap.autoUpdate = false;
    try {
      ASHFOX_POM_ENABLE_UNIFORM.value = 0;
      renderer.setRenderTarget(rt);
      renderer.clear();
      renderer.render(scene, reflCam);
    } finally {
      ASHFOX_POM_ENABLE_UNIFORM.value = 1;
      renderer.setRenderTarget(prevRT);
      renderer.xr.enabled = prevXr;
      renderer.shadowMap.autoUpdate = prevSh;
      for (const [m, v] of vis) m.visible = v;
      if (sky && skyPos) sky.position.copy(skyPos);
    }
    for (const m of mats) {
      m.uniforms.uPlanarReflMap!.value = rt.texture;
      m.uniforms.uHasPlanarRefl!.value = 1;
      (m.uniforms.uReflMatrix!.value as THREE.Matrix4).copy(reflMatrix);
      m.uniforms.uWaterY!.value = sample.waterY;
    }
  };
  return {
    refreshMeshes(meshes, seaLevel = 0) {
      seaFallback = seaLevel;
      const next = collectWaterEntriesFromMeshes(meshes);
      entries = next.entries;
      quads = next.quads;
      lastWaterY = undefined;
    },
    updateUnderwater,
    renderReflection,
    restoreFog,
    dispose(scene) {
      restoreFog(scene);
      reflRT?.dispose();
      reflRT = null;
      entries = [];
      quads = [];
    },
  };
}
