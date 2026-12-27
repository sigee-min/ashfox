/**
 * Voxel GI packed atlas pass, material hook installation, and uniform sync helpers.
 */
import * as THREE from 'three';
import { verifyWorldPrograms } from '../../regionalPrograms';
import { threeAdapter, type ThreeProgramHook } from '../../adapter';
import { GI_MAX_BRICKS, type Phase2GiUniforms, type Phase2VoxelGiProducer } from './contracts';

export interface GiHookState {
  __ashfoxGiBound?: boolean;
}

const GI_PACK_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const GI_PACK_FRAG = /* glsl */ `
uniform sampler2D uSrcShR;
uniform sampler2D uSrcShG;
uniform sampler2D uSrcShB;
uniform sampler2D uSrcGeomOpacity;
varying vec2 vUv;
void main() {
  vec4 g = texture2D(uSrcGeomOpacity, vUv);
  float skyVis = clamp(g.b, 0.0, 1.0);
  float pass = clamp(1.0 - g.r, 0.0, 1.0);
  float giMask = g.a > 0.5 ? 1.0 : 0.0;
  vec3 irr = max(vec3(
    texture2D(uSrcShR, vUv).r,
    texture2D(uSrcShG, vUv).r,
    texture2D(uSrcShB, vUv).r
  ) * 0.88622693, vec3(0.0)) * giMask;
  gl_FragColor = vec4(irr, skyVis * pass);
}
`;

const GI_VERT_PARS = /* glsl */ `
varying vec3 vAshfoxGiWorldPos;
varying vec3 vAshfoxGiWorldNormal;
`;

const GI_VERT_BODY = /* glsl */ `
#include <worldpos_vertex>
#if defined(USE_INSTANCING)
  vAshfoxGiWorldPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
  vAshfoxGiWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * objectNormal);
#else
  vAshfoxGiWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
  vAshfoxGiWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
#endif
`;

const GI_FRAG_PARS = /* glsl */ `
varying vec3 vAshfoxGiWorldPos;
varying vec3 vAshfoxGiWorldNormal;
uniform sampler2D uAshfoxGiPacked;
uniform vec2 uAshfoxGiAtlasSize;
uniform float uAshfoxGiReady;
uniform float uAshfoxGiRadianceDecode;
uniform vec4 uAshfoxGiGrid;
uniform vec4 uAshfoxGiOrigin;
uniform mat4 uAshfoxGiInvWorld;
uniform vec4 uAshfoxGiBrickKeys[${GI_MAX_BRICKS}];
vec4 ashfoxFetchGiCell(float slot, vec3 cell, float stride, float cols) {
  if (cell.x < 0.0 || cell.y < 0.0 || cell.z < 0.0 || cell.x >= stride || cell.y >= stride || cell.z >= stride) {
    return vec4(0.0);
  }
  float sliceW = stride * stride;
  float col = mod(slot, cols);
  float row = floor(slot / cols);
  vec2 tc = vec2(col * sliceW + cell.y * stride + cell.x, row * stride + cell.z);
  if (tc.x < 0.0 || tc.x >= uAshfoxGiAtlasSize.x || tc.y < 0.0 || tc.y >= uAshfoxGiAtlasSize.y) {
    return vec4(0.0);
  }
  vec4 s = texture2D(uAshfoxGiPacked, (tc + vec2(0.5)) / max(uAshfoxGiAtlasSize, vec2(1.0)));
  return vec4(s.rgb * uAshfoxGiRadianceDecode, s.a);
}
vec4 ashfoxSampleVoxelGi(vec3 worldPos, vec3 worldNormal) {
  int count = int(uAshfoxGiOrigin.w + 0.5);
  if (uAshfoxGiReady <= 0.5 || count <= 0) return vec4(0.0);
  float core = max(uAshfoxGiGrid.x, 1.0);
  float halo = max(uAshfoxGiGrid.y, 0.0);
  float stride = core + halo * 2.0;
  float scale = max(uAshfoxGiGrid.z, 1e-4);
  float cols = max(uAshfoxGiGrid.w, 1.0);
  float nLen = length(worldNormal);
  vec3 nW = nLen > 1e-4 ? worldNormal / nLen : vec3(0.0, 1.0, 0.0);
  // Offset receiver position slightly outward along world normal to sample front-side air cell.
  vec3 offsetPos = worldPos + nW * (scale * 0.5);
  vec3 localPos = (uAshfoxGiInvWorld * vec4(offsetPos, 1.0)).xyz;
  vec3 cellF = (localPos - uAshfoxGiOrigin.xyz) / scale;
  vec3 brickF = floor(cellF / core);
  float slot = -1.0;
  for (int i = 0; i < ${GI_MAX_BRICKS}; i++) {
    if (i >= count) break;
    vec4 entry = uAshfoxGiBrickKeys[i];
    vec3 d = entry.xyz - brickF;
    if (dot(d, d) < 0.25) {
      slot = entry.w;
      break;
    }
  }
  if (slot < -0.5) return vec4(0.0);
  // Opacity-weighted trilinear filter over the brick's haloed cell neighborhood (zero wall bleed).
  vec3 p = (cellF - brickF * core) + halo - vec3(0.5);
  vec3 b0 = floor(p);
  vec3 f = clamp(p - b0, vec3(0.0), vec3(1.0));
  vec3 radSum = vec3(0.0);
  float wSum = 0.0;
  for (int oz = 0; oz < 2; oz++) {
    float wz = oz == 0 ? (1.0 - f.z) : f.z;
    for (int oy = 0; oy < 2; oy++) {
      float wy = oy == 0 ? (1.0 - f.y) : f.y;
      for (int ox = 0; ox < 2; ox++) {
        float wx = ox == 0 ? (1.0 - f.x) : f.x;
        vec4 s = ashfoxFetchGiCell(slot, b0 + vec3(float(ox), float(oy), float(oz)), stride, cols);
        float w = wx * wy * wz * clamp(s.a, 0.0, 1.0);
        radSum += s.rgb * w;
        wSum += w;
      }
    }
  }
  return wSum > 1e-4 ? vec4(radSum / wSum, 1.0) : ashfoxFetchGiCell(slot, floor(cellF - brickF * core) + halo, stride, cols);
}
`;

const GI_INDIRECT_BODY = /* glsl */ `
#include <lights_fragment_end>
if (uAshfoxGiReady > 0.5) {
  vec4 ashfoxGi = ashfoxSampleVoxelGi(vAshfoxGiWorldPos, vAshfoxGiWorldNormal);
  reflectedLight.indirectDiffuse += diffuseColor.rgb * ashfoxGi.rgb * ashfoxGi.a;
}
`;

export const syncUniformMap = (target: Record<string, THREE.IUniform>, source: object): void => {
  const src = source as Record<string, { readonly value: unknown }>;
  for (const key in src) {
    if (Object.hasOwn(src, key) && target[key]) target[key].value = src[key]!.value;
  }
};

const readOwnHook = (mat: THREE.Material): ThreeProgramHook => ({
  compile: Object.hasOwn(mat, 'onBeforeCompile') ? mat.onBeforeCompile : undefined,
  cacheKey: Object.hasOwn(mat, 'customProgramCacheKey') ? mat.customProgramCacheKey : undefined,
});

const installGiHook = (
  mat: THREE.MeshStandardMaterial,
  uniforms: Phase2GiUniforms,
  hooked: Map<THREE.MeshStandardMaterial, ThreeProgramHook>,
): void => {
  const ud = mat.userData as GiHookState;
  if (ud.__ashfoxGiBound) return;
  ud.__ashfoxGiBound = true;
  const hooks = threeAdapter().materialHooks;
  hooked.set(mat, readOwnHook(mat));
  const prior = hooks.read(mat);
  hooks.install(mat, {
    cacheKey: () => `${prior.cacheKey ? prior.cacheKey.call(mat) : ''}|ashfoxGi`,
    compile: (shader, renderer) => {
      if (prior.compile) prior.compile.call(mat, shader, renderer);
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${GI_VERT_PARS}`)
        .replace('#include <worldpos_vertex>', GI_VERT_BODY);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${GI_FRAG_PARS}`)
        .replace('#include <lights_fragment_end>', GI_INDIRECT_BODY);
    },
  });
  mat.needsUpdate = true;
};

export const bindGiSceneMaterials = (
  scene: THREE.Object3D,
  uniforms: Phase2GiUniforms,
  boundShaders: Set<THREE.ShaderMaterial>,
  hooked: Map<THREE.MeshStandardMaterial, ThreeProgramHook>,
): void => {
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat || !mat.visible) continue;
      if (mat instanceof THREE.ShaderMaterial) {
        boundShaders.add(mat);
        syncUniformMap(mat.uniforms, uniforms);
      } else if (mat instanceof THREE.MeshStandardMaterial && !mat.transparent) {
        installGiHook(mat, uniforms, hooked);
      }
    }
  });
};

export class GiAtlasPacker {
  private target: THREE.WebGLRenderTarget | null = null;
  private geo: THREE.PlaneGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private scene: THREE.Scene | null = null;
  private cam: THREE.OrthographicCamera | null = null;

  pack(gi: Phase2VoxelGiProducer, renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
    const w = Math.max(1, gi.atlasWidth);
    const h = Math.max(1, gi.atlasHeight);
    if (!this.target || this.target.width !== w || this.target.height !== h) {
      this.target?.dispose();
      this.target = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false,
      });
    }
    if (!this.mat || !this.scene || !this.cam) {
      this.geo = new THREE.PlaneGeometry(2, 2);
      this.mat = new THREE.ShaderMaterial({
        uniforms: {
          uSrcShR: { value: null },
          uSrcShG: { value: null },
          uSrcShB: { value: null },
          uSrcGeomOpacity: { value: null },
        },
        vertexShader: GI_PACK_VERT,
        fragmentShader: GI_PACK_FRAG,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      });
      const quad = new THREE.Mesh(this.geo, this.mat);
      quad.frustumCulled = false;
      this.scene = new THREE.Scene();
      this.scene.add(quad);
      this.cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    }
    const tex = gi.getTextures();
    this.mat.uniforms.uSrcShR!.value = tex.shR;
    this.mat.uniforms.uSrcShG!.value = tex.shG;
    this.mat.uniforms.uSrcShB!.value = tex.shB;
    this.mat.uniforms.uSrcGeomOpacity!.value = tex.geomOpacity;
    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevAutoClear = renderer.autoClear;
    try {
      renderer.autoClear = false;
      renderer.setRenderTarget(this.target);
      if (!renderer.properties.has(this.mat))
        verifyWorldPrograms(renderer, renderer.compile(this.scene, this.cam));
      renderer.render(this.scene, this.cam);
    } finally {
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
    return this.target;
  }

  dispose(): void {
    this.target?.dispose();
    this.geo?.dispose();
    this.mat?.dispose();
    this.target = this.geo = this.mat = this.scene = this.cam = null;
  }
}
