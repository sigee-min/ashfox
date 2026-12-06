import * as THREE from 'three';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  SDK_DEFAULT_WATER_TUNING,
} from './tuning';
import {
  WORLD_FLORA_FADE_FRAG_BODY,
  WORLD_FLORA_FADE_FRAG_PARS,
  WORLD_FLORA_FADE_VERT_BODY,
  WORLD_FLORA_FADE_VERT_PARS,
  WORLD_FLORA_VERT_BODY,
  WORLD_FLORA_VERT_PARS,
  WORLD_FOLIAGE_NORM_FRAG,
  WORLD_FOLIAGE_SSS_FRAG_BODY,
  WORLD_FOLIAGE_SSS_FRAG_PARS,
} from './worldAtmoMath';
import type { AshfoxExportedWaterConfig } from './worldTypes';

const LOD_TIER_RE = /(?:^|_)LOD([0-2])$/i;
const EXCLUDED_WORLD_BOUNDS_RE = /^(?:world_horizon|ashfoxWorldSky|ashfoxWorldAtmosphere)/;
const WORLD_MICRO_PROP_RADIUS_M = SDK_DEFAULT_WATER_TUNING.reflMicroPropRadiusM;

export function isWorldWaterMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if (mesh.name.endsWith('_water') || /_water_\d+$/.test(mesh.name)) return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some((m) => m && (m.name === 'world_water' || m.name === 'world_water_cascade'));
}

export function readExportedWaterConfig(
  mats: THREE.Material | THREE.Material[],
): AshfoxExportedWaterConfig | undefined {
  const list = Array.isArray(mats) ? mats : [mats];
  for (const m of list) {
    const raw = (m?.userData as { ashfoxWater?: Record<string, unknown> } | undefined)?.ashfoxWater;
    if (!raw || typeof raw !== 'object') continue;
    return {
      ...(typeof raw.flowSpeed === 'number' ? { flowSpeed: raw.flowSpeed } : {}),
      ...(typeof raw.clarity === 'number' ? { clarity: raw.clarity } : {}),
      ...(typeof raw.waveHeight === 'number' ? { waveHeight: raw.waveHeight } : {}),
      ...(typeof raw.refraction === 'number' ? { refraction: raw.refraction } : {}),
      ...(typeof raw.foamStrength === 'number' ? { foamStrength: raw.foamStrength } : {}),
      ...(typeof raw.causticsStrength === 'number'
        ? { causticsStrength: raw.causticsStrength }
        : {}),
      ...(typeof raw.godRayStrength === 'number'
        ? { godRayStrength: raw.godRayStrength }
        : {}),
      ...(typeof raw.underwaterClarity === 'number'
        ? { underwaterClarity: raw.underwaterClarity }
        : {}),
    };
  }
  return undefined;
}

export function bindChunkWaterMeshes(
  root: THREE.Object3D,
  targetSet: Set<THREE.Mesh>,
  customMat: THREE.Material | null,
  onExportedConfig?: (cfg: AshfoxExportedWaterConfig) => void,
): void {
  root.traverse((obj) => {
    if (!isWorldWaterMesh(obj)) return;
    const ud = obj.userData as { ashfoxIsCascadeWater?: boolean };
    if (ud.ashfoxIsCascadeWater === undefined) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      ud.ashfoxIsCascadeWater = mats.some((m) => m && m.name === 'world_water_cascade');
    }
    const exported = readExportedWaterConfig(obj.material);
    if (exported && onExportedConfig) onExportedConfig(exported);
    if (customMat) obj.material = customMat;
    targetSet.add(obj);
  });
}

export function unbindChunkWaterMeshes(root: THREE.Object3D, targetSet: Set<THREE.Mesh>): void {
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) targetSet.delete(obj as THREE.Mesh);
  });
}

export function advanceWaterMaterials(
  waterMeshes: Set<THREE.Mesh>,
  elapsed: number,
  dt: number,
  speed: number,
): void {
  const seen = new Set<THREE.Material>();
  for (const mesh of waterMeshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!mat || seen.has(mat)) continue;
      seen.add(mat);
      const shader = mat as THREE.ShaderMaterial;
      if (shader.uniforms) {
        if (shader.uniforms.uTime) shader.uniforms.uTime.value = elapsed;
        if (shader.uniforms.time) shader.uniforms.time.value = elapsed;
      }
      const std = mat as THREE.MeshStandardMaterial;
      if (std.normalMap) {
        std.normalMap.wrapS = THREE.RepeatWrapping;
        std.normalMap.wrapT = THREE.RepeatWrapping;
        std.normalMap.offset.y = (std.normalMap.offset.y + dt * speed) % 1;
      }
      if (std.map) {
        std.map.wrapS = THREE.RepeatWrapping;
        std.map.wrapT = THREE.RepeatWrapping;
        std.map.offset.y = (std.map.offset.y + dt * speed) % 1;
      }
    }
  }
}

const FLORA_MATS = new Set(['world_flora_mask', 'world_foliage_mask', 'world_leaf_block', 'world_scatter']);
const isFloraMaterial = (m?: THREE.Material | null): m is THREE.Material =>
  Boolean(m && FLORA_MATS.has(m.name));
const isNoShadowFloraMat = (m?: THREE.Material | null): boolean =>
  Boolean(m && (m.name === 'world_flora_mask' || m.name === 'world_leaf_block'));
const FLORA_DEPTH_MATS = new WeakMap<{ value: number }, Map<string, THREE.MeshDepthMaterial>>();

function readFloraSwayConfig(mat: THREE.Material): {
  readonly windSway: boolean;
  readonly amp: number;
  readonly freq: number;
} {
  const cfg = (mat.userData as { ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number; swayFrequency?: number } })?.ashfoxFlora;
  const scatterOrLeaf = mat.name === 'world_leaf_block' || mat.name === 'world_scatter';
  return {
    windSway: Boolean(cfg?.windSway),
    amp: typeof cfg?.swayAmplitude === 'number' ? cfg.swayAmplitude : scatterOrLeaf || mat.name !== 'world_flora_mask' ? 0.1 : 0.14,
    freq: typeof cfg?.swayFrequency === 'number' ? cfg.swayFrequency : scatterOrLeaf ? 1.15 : 1.6,
  };
}

function getFloraSwayDepthMaterial(
  timeUniform: { value: number },
  amp: number,
  freq: number,
): THREE.MeshDepthMaterial {
  let byKey = FLORA_DEPTH_MATS.get(timeUniform);
  if (!byKey) {
    byKey = new Map();
    FLORA_DEPTH_MATS.set(timeUniform, byKey);
  }
  const key = `${amp.toFixed(4)}:${freq.toFixed(4)}`;
  const cached = byKey.get(key);
  if (cached) return cached;
  const mat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  mat.customProgramCacheKey = () => `ashfox_flora_depth_${key}`;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uFloraTime = timeUniform;
    shader.uniforms.uFloraAmp = { value: amp };
    shader.uniforms.uFloraFreq = { value: freq };
    shader.vertexShader = `${WORLD_FLORA_VERT_PARS}\n${shader.vertexShader}`.replace(
      '#include <begin_vertex>',
      WORLD_FLORA_VERT_BODY,
    );
  };
  byKey.set(key, mat);
  return mat;
}

function attachSwayDepthIfNeeded(
  mesh: THREE.Mesh,
  mats: readonly THREE.Material[],
  resolveTime: (mat: THREE.Material) => { value: number } | undefined,
): void {
  if (!mesh.castShadow) return;
  for (const m of mats) {
    if (!isFloraMaterial(m)) continue;
    const cfg = readFloraSwayConfig(m);
    if (!cfg.windSway) continue;
    const tRef = resolveTime(m);
    if (tRef) {
      mesh.customDepthMaterial = getFloraSwayDepthMaterial(tRef, cfg.amp, cfg.freq);
      return;
    }
  }
}

export function isWorldFloraMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if (mesh.name.endsWith('_flora')) return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some(isFloraMaterial);
}

interface FloraSssSpec {
  readonly strength?: number;
  readonly color?: readonly [number, number, number];
  readonly power?: number;
}

function patchFloraShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  isGroundMat: boolean,
  isLeafBlock: boolean,
  isScatter: boolean,
  windSway: boolean,
  timeUniform: { value: number },
  amp: number,
  freq: number,
  sunDirUniform: { value: THREE.Vector3 },
  sssCfg?: FloraSssSpec,
): void {
  if (!isScatter && typeof shader.fragmentShader === 'string') {
    const sssStrength =
      typeof sssCfg?.strength === 'number' ? sssCfg.strength : isGroundMat ? 0.22 : 0.34;
    const sssCol = sssCfg?.color ?? [0.58, 0.74, 0.24];
    const sssPow = typeof sssCfg?.power === 'number' ? sssCfg.power : 2.2;
    shader.uniforms.uSunDir = sunDirUniform;
    shader.uniforms.uFloraSssStrength = { value: sssStrength };
    shader.uniforms.uFloraSssColor = { value: new THREE.Vector3(sssCol[0], sssCol[1], sssCol[2]) };
    shader.uniforms.uFloraSssPower = { value: sssPow };
    if (!isLeafBlock) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <normal_fragment_begin>',
        WORLD_FOLIAGE_NORM_FRAG,
      );
    }
    shader.fragmentShader = `${WORLD_FOLIAGE_SSS_FRAG_PARS}\n${shader.fragmentShader}`.replace(
      '#include <lights_fragment_end>',
      WORLD_FOLIAGE_SSS_FRAG_BODY,
    );
    if (isGroundMat) {
      shader.fragmentShader = `${WORLD_FLORA_FADE_FRAG_PARS}\n${shader.fragmentShader}`.replace(
        '#include <alphatest_fragment>',
        WORLD_FLORA_FADE_FRAG_BODY,
      );
    }
  }
  const vertPars =
    (windSway ? `${WORLD_FLORA_VERT_PARS}\n` : '') +
    (isGroundMat ? `${WORLD_FLORA_FADE_VERT_PARS}\n` : '');
  if (vertPars) shader.vertexShader = vertPars + shader.vertexShader;
  if (windSway) {
    shader.uniforms.uFloraTime = timeUniform;
    shader.uniforms.uFloraAmp = { value: amp };
    shader.uniforms.uFloraFreq = { value: freq };
    shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', WORLD_FLORA_VERT_BODY);
  }
  if (isGroundMat) {
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>\n${WORLD_FLORA_FADE_VERT_BODY}`,
    );
  }
}

function assignMeshReflLayer(mesh: THREE.Mesh, microPropRadiusM = WORLD_MICRO_PROP_RADIUS_M): void {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const isGroundFlora =
    mesh.name.endsWith('_flora') || mats.some((m) => m?.name === 'world_flora_mask');
  if (isGroundFlora) {
    mesh.layers.set(ASHFOX_REFL_DETAIL_LAYER);
    return;
  }
  const isProp =
    /^(?:scatter|inst|village)_/i.test(mesh.name) || mats.some((m) => m?.name === 'world_scatter');
  if (!isProp || !mesh.geometry) return;
  if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
  const r = mesh.geometry.boundingSphere?.radius ?? Infinity;
  const maxScale =
    Math.max(Math.abs(mesh.scale.x), Math.abs(mesh.scale.y), Math.abs(mesh.scale.z)) || 1;
  const effR = (mesh as THREE.InstancedMesh).isInstancedMesh ? r : r * maxScale;
  if (effR < microPropRadiusM) mesh.layers.set(ASHFOX_REFL_DETAIL_LAYER);
}

function installFloraCompileHook(
  target: THREE.Material,
  source: THREE.Material,
  isGroundMat: boolean,
  isLeafBlock: boolean,
  isScatter: boolean,
  timeUniform: { value: number },
  sunDirUniform?: { value: THREE.Vector3 },
): { readonly windSway: boolean; readonly timeUniform: { value: number } } {
  const ud = source.userData as {
    ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number; swayFrequency?: number };
    ashfoxSss?: FloraSssSpec;
  };
  const targetUd = target.userData as Record<string, unknown>;
  const sunRef =
    sunDirUniform ??
    (targetUd.__ashfoxFloraSunDir as { value: THREE.Vector3 } | undefined) ??
    ({ value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() } as { value: THREE.Vector3 });
  targetUd.__ashfoxFloraSunDir = sunRef;
  const { windSway, amp, freq } = readFloraSwayConfig(source);
  const prevCompile = source.onBeforeCompile;
  const prevKey = source.customProgramCacheKey;
  const tag = isScatter
    ? windSway
      ? '|ashfox_scatter_sway'
      : ''
    : windSway
      ? '|ashfox_flora_sway'
      : '|ashfox_foliage_norm';
  target.customProgramCacheKey = () => `${prevKey ? prevKey.call(target) : ''}${tag}`;
  target.onBeforeCompile = (shader, r) => {
    if (prevCompile) prevCompile.call(target, shader, r);
    patchFloraShader(
      shader,
      isGroundMat,
      isLeafBlock,
      isScatter,
      windSway,
      timeUniform,
      amp,
      freq,
      sunRef,
      ud?.ashfoxSss,
    );
  };
  target.needsUpdate = true;
  return { windSway, timeUniform };
}

function prepareFloraMaterialClone(
  mat: THREE.Material,
  timeUniform: { value: number },
  clones: Map<THREE.Material, THREE.Material>,
  sunDirUniform?: { value: THREE.Vector3 },
): THREE.Material {
  if (!isFloraMaterial(mat)) return mat;
  if (
    mat.name === 'world_scatter' &&
    !(mat.userData as { ashfoxFlora?: { windSway?: boolean } } | undefined)?.ashfoxFlora?.windSway
  ) {
    return mat;
  }
  const existing = clones.get(mat);
  if (existing) return existing;
  const cloned = mat.clone();
  installFloraCompileHook(
    cloned,
    mat,
    mat.name === 'world_flora_mask',
    mat.name === 'world_leaf_block',
    mat.name === 'world_scatter',
    timeUniform,
    sunDirUniform,
  );
  clones.set(mat, cloned);
  return cloned;
}

export function syncWorldFloraSunDir(root: THREE.Object3D, sunDir: THREE.Vector3): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!isFloraMaterial(m)) continue;
      const ud = m.userData as Record<string, unknown>;
      const u = (ud.__ashfoxFloraSunDir ??= { value: sunDir.clone() }) as { value: THREE.Vector3 };
      u.value.copy(sunDir);
    }
  });
}

export function bindChunkFloraMeshes(
  root: THREE.Object3D,
  timeUniform: { value: number },
  clones: Map<THREE.Material, THREE.Material>,
  sunDirUniform?: { value: THREE.Vector3 },
): void {
  root.traverse((obj) => {
    const rawMesh = obj as THREE.Mesh;
    if (!rawMesh.isMesh) return;
    assignMeshReflLayer(rawMesh);
    if (!isWorldFloraMesh(obj)) return;
    const mats = Array.isArray(rawMesh.material) ? rawMesh.material : [rawMesh.material];
    const skipShadow = rawMesh.name.endsWith('_flora') || mats.some(isNoShadowFloraMat);
    if (skipShadow) rawMesh.castShadow = false;
    rawMesh.receiveShadow = true;
    let changed = false;
    const next = mats.map((mat) => {
      const rep = prepareFloraMaterialClone(mat, timeUniform, clones, sunDirUniform);
      if (rep !== mat) changed = true;
      return rep;
    });
    if (changed) rawMesh.material = Array.isArray(rawMesh.material) ? next : next[0]!;
    attachSwayDepthIfNeeded(rawMesh, next, () => timeUniform);
  });
}

export function attachFloraWindHook(
  root: THREE.Object3D,
  floraUniforms: Set<{ value: number }>,
  sunDirUniform?: { value: THREE.Vector3 },
): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    if (mesh.name.endsWith('_flora') || mats.some(isNoShadowFloraMat)) mesh.castShadow = false;
    for (const mat of mats) {
      if (!isFloraMaterial(mat)) continue;
      if (
        mat.name === 'world_scatter' &&
        !(mat.userData as { ashfoxFlora?: { windSway?: boolean } } | undefined)?.ashfoxFlora?.windSway
      ) {
        continue;
      }
      const ud = mat.userData as Record<string, unknown>;
      const timeUniform = (ud.__ashfoxFloraTime ??= { value: 0 }) as { value: number };
      const windSway = Boolean(
        (ud as { ashfoxFlora?: { windSway?: boolean } }).ashfoxFlora?.windSway,
      );
      if (windSway) floraUniforms.add(timeUniform);
      if (ud.__ashfoxFloraBound) continue;
      ud.__ashfoxFloraBound = true;
      installFloraCompileHook(
        mat,
        mat,
        mat.name === 'world_flora_mask',
        mat.name === 'world_leaf_block',
        mat.name === 'world_scatter',
        timeUniform,
        sunDirUniform,
      );
    }
    attachSwayDepthIfNeeded(
      mesh,
      mats,
      (m) => (m.userData as { __ashfoxFloraTime?: { value: number } } | undefined)?.__ashfoxFloraTime,
    );
  });
}

export function applyInitialLod0(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const m = LOD_TIER_RE.exec(obj.name || '');
    if (!m) return;
    obj.visible = m[1] === '0';
  });
}

export function assignLoaderReflectionLayers(
  root: THREE.Object3D,
  microPropRadiusM = WORLD_MICRO_PROP_RADIUS_M,
): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) assignMeshReflLayer(mesh, microPropRadiusM);
  });
}

function isExteriorHorizonTri(
  pos: THREE.BufferAttribute,
  norm: THREE.BufferAttribute | undefined,
  matrix: THREE.Matrix4,
  a: number,
  b: number,
  c: number,
  half: number,
): boolean {
  const e = matrix.elements;
  const wx = (i: number) => pos.getX(i) * e[0]! + pos.getY(i) * e[4]! + pos.getZ(i) * e[8]! + e[12]!;
  const wz = (i: number) => pos.getX(i) * e[2]! + pos.getY(i) * e[6]! + pos.getZ(i) * e[10]! + e[14]!;
  const [ax, az, bx, bz, cx, cz] = [wx(a), wz(a), wx(b), wz(b), wx(c), wz(c)];
  if (Math.max(Math.abs(ax), Math.abs(az), Math.abs(bx), Math.abs(bz), Math.abs(cx), Math.abs(cz)) > half + 1e-3) {
    return true;
  }
  if (!norm) return false;
  const tx = (ax + bx + cx) / 3;
  const tz = (az + bz + cz) / 3;
  const onPerimeter = Math.abs(Math.abs(tx) - half) < 1e-2 || Math.abs(Math.abs(tz) - half) < 1e-2;
  return onPerimeter && norm.getX(a) * tx + norm.getZ(a) * tz < -1e-3;
}

export function stripInteriorHorizonOverlap(root: THREE.Object3D, half: number): void {
  root.updateMatrixWorld(true);
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const geo = mesh.geometry;
    const pos = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
    const idx = geo.getIndex();
    if (!pos || !idx) return;
    const norm = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const kept: number[] = [];
    for (let i = 0; i < idx.count; i += 3) {
      const [a, b, c] = [idx.getX(i), idx.getX(i + 1), idx.getX(i + 2)];
      if (isExteriorHorizonTri(pos, norm, mesh.matrixWorld, a, b, c, half)) kept.push(a, b, c);
    }
    if (kept.length === 0) mesh.visible = false;
    else if (kept.length !== idx.count) geo.setIndex(kept);
  });
}

export function initPartTextures(root: THREE.Object3D, renderer?: THREE.WebGLRenderer): void {
  if (!renderer || typeof renderer.initTexture !== 'function') return;
  const seen = new Set<THREE.Texture>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!mat) continue;
      for (const val of Object.values(mat)) {
        const tex = val as THREE.Texture | null | undefined;
        if (tex && tex.isTexture && !seen.has(tex)) {
          seen.add(tex);
          renderer.initTexture(tex);
        }
      }
    }
  });
}

export interface WorldMetaView {
  readonly size?: number;
  readonly edge?: string;
  readonly playableBounds?: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly cameraSpawn?: {
    readonly position: readonly [number, number, number];
    readonly target: readonly [number, number, number];
    readonly fovDeg: number;
    readonly minDistance: number;
    readonly maxDistance: number;
  };
}

export function computePlayableWorldBounds(root: THREE.Object3D): THREE.Box3 {
  const meta = (root.userData as { worldMeta?: WorldMetaView } | undefined)?.worldMeta;
  if (meta?.playableBounds) {
    const { min, max } = meta.playableBounds;
    return new THREE.Box3(
      new THREE.Vector3(min[0], min[1], min[2]),
      new THREE.Vector3(max[0], max[1], max[2]),
    );
  }
  const box = new THREE.Box3();
  const stack: THREE.Object3D[] = [root];
  root.updateMatrixWorld(true);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (EXCLUDED_WORLD_BOUNDS_RE.test(cur.name || '')) continue;
    const mesh = cur as THREE.Mesh;
    if (mesh.isMesh && mesh.geometry) {
      mesh.geometry.computeBoundingBox();
      if (mesh.geometry.boundingBox) {
        box.union(mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld));
      }
    }
    for (const child of cur.children) stack.push(child);
  }
  if (box.isEmpty() && typeof meta?.size === 'number') {
    const half = meta.size * 0.5;
    box.set(new THREE.Vector3(-half, -20, -half), new THREE.Vector3(half, 90, half));
  }
  return box;
}

export function computeWorldFrustumPlanes(
  root?: THREE.Object3D | null,
): { readonly near: number; readonly far: number; readonly size: number } {
  const meta = (root?.userData as { worldMeta?: WorldMetaView } | undefined)?.worldMeta;
  const size = meta?.size || 256;
  let horizonRadius = meta?.edge === 'ocean' ? Math.max(4200, size * 0.5 + 2048) : size * 1.5;
  const horizon = root?.getObjectByName('world_horizon');
  if (horizon) {
    const hBox = new THREE.Box3().setFromObject(horizon);
    if (!hBox.isEmpty()) {
      horizonRadius = Math.max(
        horizonRadius,
        Math.hypot(
          Math.max(Math.abs(hBox.min.x), Math.abs(hBox.max.x)),
          Math.max(Math.abs(hBox.min.z), Math.abs(hBox.max.z)),
        ),
      );
    }
  }
  return { near: 0.25, far: Math.max(size * 6, horizonRadius * 1.25), size };
}
