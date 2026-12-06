import * as THREE from 'three';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  WORLD_FLORA_FADE_FRAG_BODY,
  WORLD_FLORA_FADE_FRAG_PARS,
  WORLD_FLORA_FADE_VERT_BODY,
  WORLD_FLORA_FADE_VERT_PARS,
  WORLD_FLORA_VERT_BODY,
  WORLD_FLORA_VERT_PARS,
  WORLD_FOLIAGE_NORM_FRAG,
  WORLD_WATER_TUNING,
} from '@ashfox/engine-core/exports/worldSdk';

const LOD_TIER_RE = /(?:^|_)LOD([0-2])$/i;

export const applyInitialLod0 = (root: THREE.Object3D): void => {
  root.traverse((obj) => {
    const m = LOD_TIER_RE.exec(obj.name || '');
    if (!m) return;
    obj.visible = m[1] === '0';
  });
};

const patchFloraShader = (
  shader: THREE.WebGLProgramParametersWithUniforms,
  isGroundFlora: boolean,
  windSway: boolean,
  timeUniform: { value: number },
  amp: number,
  freq: number,
): void => {
  if (typeof shader.fragmentShader === 'string') {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <normal_fragment_begin>',
      WORLD_FOLIAGE_NORM_FRAG,
    );
    if (isGroundFlora) {
      shader.fragmentShader = `${WORLD_FLORA_FADE_FRAG_PARS}\n${shader.fragmentShader}`.replace(
        '#include <alphatest_fragment>',
        WORLD_FLORA_FADE_FRAG_BODY,
      );
    }
  }
  const vertPars = [
    ...(windSway ? [WORLD_FLORA_VERT_PARS] : []),
    ...(isGroundFlora ? [WORLD_FLORA_FADE_VERT_PARS] : []),
  ].join('\n');
  if (vertPars) shader.vertexShader = `${vertPars}\n${shader.vertexShader}`;
  if (windSway) {
    shader.uniforms.uFloraTime = timeUniform;
    shader.uniforms.uFloraAmp = { value: amp };
    shader.uniforms.uFloraFreq = { value: freq };
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      WORLD_FLORA_VERT_BODY,
    );
  }
  if (isGroundFlora) {
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>\n${WORLD_FLORA_FADE_VERT_BODY}`,
    );
  }
};

const bindFloraMaterial = (mat: THREE.Material, floraUniforms: Set<{ value: number }>): void => {
  if (mat.name !== 'world_flora_mask' && mat.name !== 'world_foliage_mask') return;
  const isGroundFlora = mat.name === 'world_flora_mask';
  const cfg = (
    mat.userData as {
      ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number; swayFrequency?: number };
    }
  )?.ashfoxFlora;
  const ud = mat.userData as Record<string, unknown>;
  const timeUniform = (ud.__ashfoxFloraTime ??= { value: 0 }) as { value: number };
  const windSway = Boolean(cfg?.windSway);
  if (windSway) floraUniforms.add(timeUniform);
  if (ud.__ashfoxFloraBound) return;
  ud.__ashfoxFloraBound = true;
  const amp =
    typeof cfg?.swayAmplitude === 'number' ? cfg.swayAmplitude : isGroundFlora ? 0.14 : 0.1;
  const freq = typeof cfg?.swayFrequency === 'number' ? cfg.swayFrequency : 1.6;
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  const tag = windSway ? '|ashfox_flora_sway' : '|ashfox_foliage_norm';
  mat.customProgramCacheKey = () => `${prevKey ? prevKey.call(mat) : ''}${tag}`;
  mat.onBeforeCompile = (shader, r) => {
    if (prevCompile) prevCompile.call(mat, shader, r);
    patchFloraShader(shader, isGroundFlora, windSway, timeUniform, amp, freq);
  };
  mat.needsUpdate = true;
};

export const attachFloraWindHook = (
  root: THREE.Object3D,
  floraUniforms: Set<{ value: number }>,
): void => {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (mat) bindFloraMaterial(mat, floraUniforms);
    }
  });
};

const assignMeshReflectionLayer = (mesh: THREE.Mesh): void => {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const isFlora = mesh.name.endsWith('_flora') || mats.some((m) => m?.name === 'world_flora_mask');
  if (isFlora) {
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
  if (effR < WORLD_WATER_TUNING.reflMicroPropRadiusM) {
    mesh.layers.set(ASHFOX_REFL_DETAIL_LAYER);
  }
};

export const assignLoaderReflectionLayers = (root: THREE.Object3D): void => {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) assignMeshReflectionLayer(mesh);
  });
};

const isExteriorHorizonTri = (
  pos: THREE.BufferAttribute,
  norm: THREE.BufferAttribute | undefined,
  matrix: THREE.Matrix4,
  a: number,
  b: number,
  c: number,
  half: number,
): boolean => {
  const e = matrix.elements;
  const wx = (i: number) =>
    pos.getX(i) * e[0]! + pos.getY(i) * e[4]! + pos.getZ(i) * e[8]! + e[12]!;
  const wz = (i: number) =>
    pos.getX(i) * e[2]! + pos.getY(i) * e[6]! + pos.getZ(i) * e[10]! + e[14]!;
  const [ax, az, bx, bz, cx, cz] = [wx(a), wz(a), wx(b), wz(b), wx(c), wz(c)];
  const maxAbs = Math.max(
    Math.abs(ax),
    Math.abs(az),
    Math.abs(bx),
    Math.abs(bz),
    Math.abs(cx),
    Math.abs(cz),
  );
  if (maxAbs > half + 1e-3) return true;
  if (!norm) return false;
  const tx = (ax + bx + cx) / 3;
  const tz = (az + bz + cz) / 3;
  const onPerimeter = Math.abs(Math.abs(tx) - half) < 1e-2 || Math.abs(Math.abs(tz) - half) < 1e-2;
  return onPerimeter && norm.getX(a) * tx + norm.getZ(a) * tz < -1e-3;
};

const stripInteriorHorizonMesh = (mesh: THREE.Mesh, half: number): void => {
  const geo = mesh.geometry;
  const pos = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
  const idx = geo.getIndex();
  if (!pos || !idx) return;
  const norm = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const kept: number[] = [];
  for (let i = 0; i < idx.count; i += 3) {
    const a = idx.getX(i);
    const b = idx.getX(i + 1);
    const c = idx.getX(i + 2);
    if (isExteriorHorizonTri(pos, norm, mesh.matrixWorld, a, b, c, half)) kept.push(a, b, c);
  }
  if (kept.length === 0) mesh.visible = false;
  else if (kept.length !== idx.count) geo.setIndex(kept);
};

export const stripInteriorHorizonOverlap = (root: THREE.Object3D, half: number): void => {
  root.updateMatrixWorld(true);
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) stripInteriorHorizonMesh(obj as THREE.Mesh, half);
  });
};

const initMaterialTextures = (
  mat: THREE.Material | null | undefined,
  seen: Set<THREE.Texture>,
  renderer: THREE.WebGLRenderer,
): void => {
  if (!mat) return;
  for (const val of Object.values(mat)) {
    const tex = val as THREE.Texture | null | undefined;
    if (tex && tex.isTexture && !seen.has(tex)) {
      seen.add(tex);
      renderer.initTexture(tex);
    }
  }
};

export const initPartTextures = (root: THREE.Object3D, renderer?: THREE.WebGLRenderer): void => {
  if (!renderer || typeof renderer.initTexture !== 'function') return;
  const seen = new Set<THREE.Texture>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) initMaterialTextures(mat, seen, renderer);
  });
};
