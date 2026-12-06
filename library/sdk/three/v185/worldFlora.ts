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

export function isWorldFloraMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if (mesh.name.endsWith('_flora')) return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some(
    (m) =>
      m &&
      (m.name === 'world_flora_mask' ||
        m.name === 'world_foliage_mask' ||
        m.name === 'world_leaf_block'),
  );
}

function patchFloraShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  isGroundMat: boolean,
  isLeafBlock: boolean,
  windSway: boolean,
  timeUniform: { value: number },
  amp: number,
  freq: number,
): void {
  if (typeof shader.fragmentShader === 'string') {
    if (!isLeafBlock) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <normal_fragment_begin>',
        WORLD_FOLIAGE_NORM_FRAG,
      );
    }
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

function prepareFloraMaterialClone(
  mat: THREE.Material,
  timeUniform: { value: number },
  clones: Map<THREE.Material, THREE.Material>,
): THREE.Material {
  if (
    !mat ||
    (mat.name !== 'world_flora_mask' &&
      mat.name !== 'world_foliage_mask' &&
      mat.name !== 'world_leaf_block')
  ) {
    return mat;
  }
  const existing = clones.get(mat);
  if (existing) return existing;
  const isGroundMat = mat.name === 'world_flora_mask';
  const isLeafBlock = mat.name === 'world_leaf_block';
  const cfg = (
    mat.userData as
      | { ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number; swayFrequency?: number } }
      | undefined
  )?.ashfoxFlora;
  const amp = typeof cfg?.swayAmplitude === 'number' ? cfg.swayAmplitude : isLeafBlock ? 0.1 : 0.14;
  const freq =
    typeof cfg?.swayFrequency === 'number' ? cfg.swayFrequency : isLeafBlock ? 1.15 : 1.6;
  const cloned = mat.clone();
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  const tag = cfg?.windSway ? '|ashfox_flora_sway' : '|ashfox_foliage_norm';
  cloned.customProgramCacheKey = () => `${prevKey ? prevKey.call(cloned) : ''}${tag}`;
  cloned.onBeforeCompile = (shader, r) => {
    if (prevCompile) prevCompile.call(cloned, shader, r);
    patchFloraShader(shader, isGroundMat, isLeafBlock, Boolean(cfg?.windSway), timeUniform, amp, freq);
  };
  cloned.needsUpdate = true;
  clones.set(mat, cloned);
  return cloned;
}

export function bindChunkFloraMeshes(
  root: THREE.Object3D,
  timeUniform: { value: number },
  clones: Map<THREE.Material, THREE.Material>,
): void {
  root.traverse((obj) => {
    const rawMesh = obj as THREE.Mesh;
    if (!rawMesh.isMesh) return;
    assignMeshReflLayer(rawMesh);
    if (!isWorldFloraMesh(obj)) return;
    const mats = Array.isArray(rawMesh.material) ? rawMesh.material : [rawMesh.material];
    const isGroundFlora =
      rawMesh.name.endsWith('_flora') || mats.some((m) => m && m.name === 'world_flora_mask');
    if (isGroundFlora) rawMesh.castShadow = false;
    rawMesh.receiveShadow = true;
    let changed = false;
    const next = mats.map((mat) => {
      const rep = prepareFloraMaterialClone(mat, timeUniform, clones);
      if (rep !== mat) changed = true;
      return rep;
    });
    if (changed) rawMesh.material = Array.isArray(rawMesh.material) ? next : next[0]!;
  });
}

export function attachFloraWindHook(
  root: THREE.Object3D,
  floraUniforms: Set<{ value: number }>,
): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (
        !mat ||
        (mat.name !== 'world_flora_mask' &&
          mat.name !== 'world_foliage_mask' &&
          mat.name !== 'world_leaf_block')
      ) {
        continue;
      }
      const isGroundMat = mat.name === 'world_flora_mask';
      const isLeafBlock = mat.name === 'world_leaf_block';
      const cfg = (
        mat.userData as {
          ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number; swayFrequency?: number };
        }
      )?.ashfoxFlora;
      const ud = mat.userData as Record<string, unknown>;
      const timeUniform = (ud.__ashfoxFloraTime ??= { value: 0 }) as { value: number };
      const windSway = Boolean(cfg?.windSway);
      if (windSway) floraUniforms.add(timeUniform);
      if (ud.__ashfoxFloraBound) continue;
      ud.__ashfoxFloraBound = true;
      const amp =
        typeof cfg?.swayAmplitude === 'number'
          ? cfg.swayAmplitude
          : isLeafBlock
            ? 0.1
            : isGroundMat
              ? 0.14
              : 0.1;
      const freq =
        typeof cfg?.swayFrequency === 'number' ? cfg.swayFrequency : isLeafBlock ? 1.15 : 1.6;
      const prevCompile = mat.onBeforeCompile;
      const prevKey = mat.customProgramCacheKey;
      const tag = windSway ? '|ashfox_flora_sway' : '|ashfox_foliage_norm';
      mat.customProgramCacheKey = () => `${prevKey ? prevKey.call(mat) : ''}${tag}`;
      mat.onBeforeCompile = (shader, r) => {
        if (prevCompile) prevCompile.call(mat, shader, r);
        patchFloraShader(shader, isGroundMat, isLeafBlock, windSway, timeUniform, amp, freq);
      };
      mat.needsUpdate = true;
    }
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
