/**
 * Preallocated WebGL2 RGBA16F ping-pong LPV pass for Three.js (Track A, #3047).
 * Strictly zero imports from `@ashfox/` or `engine-core`.
 * Allocates all render targets, textures, geometry and shader materials ONCE at creation;
 * per-frame updates are allocation-free and perform zero compileShader, linkProgram,
 * createFramebuffer, texImage2D or texImage3D calls after warmup.
 */

import * as THREE from 'three';
import {
  VOXEL_GI_ATLAS_COLS,
  VOXEL_GI_ATLAS_HEIGHT,
  VOXEL_GI_ATLAS_ROWS,
  VOXEL_GI_ATLAS_WIDTH,
  VOXEL_GI_BRICK_STRIDE,
  VOXEL_GI_CELL_COUNT,
  VOXEL_GI_SLICE_HEIGHT,
  VOXEL_GI_SLICE_WIDTH,
  decodeVoxelGiPayload,
  voxelGiBrickKey,
  type VoxelGiPayloadBrick,
} from '../../../spec/voxelGi';
import { worldChunkFile } from '../../../spec/worldManifest';

type VoxelGiQualityTier = 'balanced' | 'high' | 'ultra';

interface VoxelGiTierLimits {
  readonly iterations: number;
  readonly dirtyBricksPerFrame: number;
}

const TIER_LIMITS: Readonly<Record<VoxelGiQualityTier, VoxelGiTierLimits>> = Object.freeze({
  balanced: { iterations: 2, dirtyBricksPerFrame: 4 },
  high: { iterations: 3, dirtyBricksPerFrame: 8 },
  ultra: { iterations: 4, dirtyBricksPerFrame: 16 },
});

const BRICK_STRIDE = VOXEL_GI_BRICK_STRIDE;
const SLICE_W = VOXEL_GI_SLICE_WIDTH;
const SLICE_H = VOXEL_GI_SLICE_HEIGHT;
const ATLAS_COLS = VOXEL_GI_ATLAS_COLS;
const ATLAS_ROWS = VOXEL_GI_ATLAS_ROWS;
const ATLAS_W = VOXEL_GI_ATLAS_WIDTH;
const ATLAS_H = VOXEL_GI_ATLAS_HEIGHT;
const MAX_BRICKS = ATLAS_COLS * ATLAS_ROWS;

const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const PROPAGATE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uSrcSh;
uniform sampler2D uGeomOpacity;
uniform sampler2D uGeomAlbedo;
uniform vec2 uAtlasSize;
uniform float uBrickStride;
uniform float uChannelSelector;

vec4 fetchAt(sampler2D tex, vec2 coord) {
  vec2 uv = (clamp(coord, vec2(0.0), uAtlasSize - vec2(1.0)) + vec2(0.5)) / uAtlasSize;
  return texture2D(tex, uv);
}

void main() {
  vec2 tc = floor(gl_FragCoord.xy);
  float sliceW = uBrickStride * uBrickStride;
  vec2 brickOrigin = vec2(floor(tc.x / sliceW) * sliceW, floor(tc.y / uBrickStride) * uBrickStride);
  float lx = tc.x - brickOrigin.x;
  float py = floor(lx / uBrickStride);
  float px = lx - py * uBrickStride;
  float pz = tc.y - brickOrigin.y;
  vec3 p = vec3(px, py, pz);

  vec4 selfSh = fetchAt(uSrcSh, tc);
  vec4 selfGeom = fetchAt(uGeomOpacity, tc);
  float selfPass = clamp(1.0 - selfGeom.r * (1.0 - selfGeom.g), 0.0, 1.0);
  vec4 outSh = selfSh;

  vec3 dirs[6];
  dirs[0] = vec3(1.0, 0.0, 0.0);
  dirs[1] = vec3(-1.0, 0.0, 0.0);
  dirs[2] = vec3(0.0, 1.0, 0.0);
  dirs[3] = vec3(0.0, -1.0, 0.0);
  dirs[4] = vec3(0.0, 0.0, 1.0);
  dirs[5] = vec3(0.0, 0.0, -1.0);

  for (int i = 0; i < 6; i++) {
    vec3 df = dirs[i];
    vec3 np = p - df;
    if (np.x < 0.0 || np.x >= uBrickStride || np.y < 0.0 || np.y >= uBrickStride || np.z < 0.0 || np.z >= uBrickStride) {
      continue;
    }
    vec2 nc = vec2(brickOrigin.x + np.y * uBrickStride + np.x, brickOrigin.y + np.z);
    vec4 nSh = fetchAt(uSrcSh, nc);
    float flux = max(nSh.x * 0.28209479 + dot(nSh.yzw, df) * 0.48860251, 0.0);
    if (selfPass <= 0.01) {
      continue;
    }
    float e = flux * 0.25 * selfPass;
    outSh += vec4(e * 0.28209479, df * (e * 0.48860251));
    vec4 wallGeom = fetchAt(uGeomOpacity, nc);
    float wallPass = clamp(1.0 - wallGeom.r * (1.0 - wallGeom.g), 0.0, 1.0);
    if (wallPass <= 0.01) {
      float outFlux = max(selfSh.x * 0.28209479 + dot(selfSh.yzw, -df) * 0.48860251, 0.0);
      vec3 wallAlb = fetchAt(uGeomAlbedo, nc).rgb;
      float chAlb = uChannelSelector < 0.5 ? wallAlb.r : (uChannelSelector < 1.5 ? wallAlb.g : wallAlb.b);
      float be = outFlux * chAlb * 0.65 * 0.25;
      outSh += vec4(be * 0.28209479, df * (be * 0.48860251));
    }
  }
  gl_FragColor = outSh;
}
`;

interface VoxelGiUploadBrick {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly cellScaleM?: number;
  readonly boundsMin?: readonly [number, number, number];
  readonly boundsMax?: readonly [number, number, number];
  readonly valid?: boolean;
  readonly staticBounceExcluded?: boolean;
  readonly opacity: Float32Array;
  readonly transmittance: Float32Array;
  readonly skyVisibility: Float32Array;
  readonly albedo: Float32Array;
  readonly shR: Float32Array;
  readonly shG: Float32Array;
  readonly shB: Float32Array;
}

interface VoxelGiChunkDecodeRequest {
  readonly cx: number;
  readonly cz: number;
  readonly giBinPath?: string;
  readonly readBytes: (path: string) => Promise<Uint8Array | undefined>;
}

interface ThreeVoxelGiPass {
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly estimatedBytes: number;
  readonly activeBrickCount: () => number;
  readonly getBrickSlot: (cx: number, cy: number, cz: number) => number | undefined;
  readonly getTextures: () => {
    readonly shR: THREE.Texture;
    readonly shG: THREE.Texture;
    readonly shB: THREE.Texture;
    readonly geomOpacity: THREE.DataTexture;
  };
  readonly decodeChunk: (
    request: VoxelGiChunkDecodeRequest,
  ) => Promise<readonly VoxelGiPayloadBrick[]>;
  readonly uploadBrick: (brick: VoxelGiUploadBrick) => number;
  readonly evictBrick: (cx: number, cy: number, cz: number) => boolean;
  readonly propagate: () => void;
  readonly setTier: (tier: VoxelGiQualityTier) => void;
  readonly warmup: () => void;
  readonly dispose: () => void;
}

const isFiniteBuf = (arr: Float32Array): boolean => {
  for (let i = 0; i < arr.length; i += 1) {
    if (!Number.isFinite(arr[i]!)) return false;
  }
  return true;
};

const assertUploadBrick = (brick: VoxelGiUploadBrick): void => {
  if (!Number.isInteger(brick.cx) || !Number.isInteger(brick.cy) || !Number.isInteger(brick.cz)) {
    throw new RangeError('Voxel GI brick coordinates must be integers');
  }
  if (brick.valid === false) {
    throw new Error('Voxel GI brick marked invalid');
  }
  if (
    brick.cellScaleM !== undefined &&
    (!Number.isFinite(brick.cellScaleM) || brick.cellScaleM <= 0)
  ) {
    throw new RangeError('Voxel GI brick cellScaleM must be positive finite');
  }
  if (brick.boundsMin !== undefined || brick.boundsMax !== undefined) {
    if (!brick.boundsMin || !brick.boundsMax) {
      throw new Error('Voxel GI brick bounds must provide both boundsMin and boundsMax');
    }
    for (let i = 0; i < 3; i += 1) {
      const lo = brick.boundsMin[i]!;
      const hi = brick.boundsMax[i]!;
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) {
        throw new Error(`Voxel GI brick invalid bounds axis ${i}`);
      }
    }
  }
  if (
    brick.opacity.length !== VOXEL_GI_CELL_COUNT ||
    brick.transmittance.length !== VOXEL_GI_CELL_COUNT ||
    brick.skyVisibility.length !== VOXEL_GI_CELL_COUNT ||
    brick.albedo.length !== VOXEL_GI_CELL_COUNT * 3 ||
    brick.shR.length !== VOXEL_GI_CELL_COUNT * 4 ||
    brick.shG.length !== VOXEL_GI_CELL_COUNT * 4 ||
    brick.shB.length !== VOXEL_GI_CELL_COUNT * 4
  ) {
    throw new RangeError('Voxel GI brick channel length mismatch');
  }
  if (
    !isFiniteBuf(brick.opacity) ||
    !isFiniteBuf(brick.transmittance) ||
    !isFiniteBuf(brick.skyVisibility) ||
    !isFiniteBuf(brick.albedo) ||
    !isFiniteBuf(brick.shR) ||
    !isFiniteBuf(brick.shG) ||
    !isFiniteBuf(brick.shB)
  ) {
    throw new Error('Voxel GI brick contains non-finite values');
  }
};

const makeHalfTarget = (): THREE.WebGLRenderTarget =>
  new THREE.WebGLRenderTarget(ATLAS_W, ATLAS_H, {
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

const makeDataTex = (
  data: Uint8Array | Float32Array,
  type: THREE.TextureDataType,
): THREE.DataTexture => {
  const tex = new THREE.DataTexture(data, ATLAS_W, ATLAS_H, THREE.RGBAFormat, type);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
};

/**
 * Creates a preallocated RGBA16F ping-pong LPV pass (~3.5 MiB total resident memory).
 * Uses `copyTextureToTexture` / in-place buffer writes so post-warmup frames allocate zero
 * textures, framebuffers or shaders.
 */
export const createThreeVoxelGiPass = (
  renderer: THREE.WebGLRenderer,
  initialTier: VoxelGiQualityTier = 'high',
): ThreeVoxelGiPass => {
  let tier: VoxelGiQualityTier = initialTier;
  const slots = new Map<string, number>();
  const freeSlots: number[] = [];
  for (let i = MAX_BRICKS - 1; i >= 0; i -= 1) freeSlots.push(i);

  const shR: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] = [
    makeHalfTarget(),
    makeHalfTarget(),
  ];
  const shG: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] = [
    makeHalfTarget(),
    makeHalfTarget(),
  ];
  const shB: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] = [
    makeHalfTarget(),
    makeHalfTarget(),
  ];
  const geomOpacityData = new Uint8Array(ATLAS_W * ATLAS_H * 4);
  const geomAlbedoData = new Uint8Array(ATLAS_W * ATLAS_H * 4);
  const seedRData = new Float32Array(ATLAS_W * ATLAS_H * 4);
  const seedGData = new Float32Array(ATLAS_W * ATLAS_H * 4);
  const seedBData = new Float32Array(ATLAS_W * ATLAS_H * 4);

  const geomOpacityTex = makeDataTex(geomOpacityData, THREE.UnsignedByteType);
  const geomAlbedoTex = makeDataTex(geomAlbedoData, THREE.UnsignedByteType);
  const seedRTex = makeDataTex(seedRData, THREE.FloatType);
  const seedGTex = makeDataTex(seedGData, THREE.FloatType);
  const seedBTex = makeDataTex(seedBData, THREE.FloatType);

  // Reusable brick-sized patch buffers (zero per-frame allocations).
  const patchGeom = new Uint8Array(SLICE_W * SLICE_H * 4);
  const patchAlb = new Uint8Array(SLICE_W * SLICE_H * 4);
  const patchSh = new Float32Array(SLICE_W * SLICE_H * 4);
  const patchDst = new THREE.Vector2(0, 0);
  const patchTexGeom = new THREE.DataTexture(
    patchGeom,
    SLICE_W,
    SLICE_H,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  const patchTexAlb = new THREE.DataTexture(
    patchAlb,
    SLICE_W,
    SLICE_H,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  const patchTexSh = new THREE.DataTexture(
    patchSh,
    SLICE_W,
    SLICE_H,
    THREE.RGBAFormat,
    THREE.FloatType,
  );

  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const propMat = new THREE.ShaderMaterial({
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: PROPAGATE_FRAG,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uSrcSh: { value: shR[0].texture },
      uGeomOpacity: { value: geomOpacityTex },
      uGeomAlbedo: { value: geomAlbedoTex },
      uAtlasSize: { value: new THREE.Vector2(ATLAS_W, ATLAS_H) },
      uBrickStride: { value: BRICK_STRIDE },
      uChannelSelector: { value: 0 },
    },
  });
  const quadScene = new THREE.Scene();
  quadScene.add(new THREE.Mesh(quadGeo, propMat));
  const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const copyMat = new THREE.ShaderMaterial({
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D uSrc;
      varying vec2 vUv;
      void main() { gl_FragColor = texture2D(uSrc, vUv); }
    `,
    depthTest: false,
    depthWrite: false,
    uniforms: { uSrc: { value: seedRTex } },
  });
  const copyScene = new THREE.Scene();
  copyScene.add(new THREE.Mesh(quadGeo, copyMat));

  let activeIdx = 0;
  let disposed = false;

  const copySeedToTarget = (src: THREE.Texture, dst: THREE.WebGLRenderTarget): void => {
    const prev = renderer.getRenderTarget();
    copyMat.uniforms.uSrc!.value = src;
    renderer.setRenderTarget(dst);
    renderer.render(copyScene, orthoCam);
    renderer.setRenderTarget(prev);
  };

  const writeBrickSlot = (slot: number, brick: VoxelGiUploadBrick | null): void => {
    const col = slot % ATLAS_COLS;
    const row = Math.floor(slot / ATLAS_COLS);
    patchDst.set(col * SLICE_W, row * SLICE_H);
    if (!brick) {
      patchGeom.fill(0);
      patchAlb.fill(0);
      patchSh.fill(0);
    } else {
      for (let pz = 0; pz < BRICK_STRIDE; pz += 1) {
        for (let py = 0; py < BRICK_STRIDE; py += 1) {
          for (let px = 0; px < BRICK_STRIDE; px += 1) {
            const cIdx = (pz * BRICK_STRIDE + px) * BRICK_STRIDE + py;
            const pIdx = (pz * SLICE_W + py * BRICK_STRIDE + px) * 4;
            patchGeom[pIdx] = Math.round(Math.min(1, Math.max(0, brick.opacity[cIdx]!)) * 255);
            patchGeom[pIdx + 1] = Math.round(
              Math.min(1, Math.max(0, brick.transmittance[cIdx]!)) * 255,
            );
            patchGeom[pIdx + 2] = Math.round(
              Math.min(1, Math.max(0, brick.skyVisibility[cIdx]!)) * 255,
            );
            patchGeom[pIdx + 3] = 255;
            patchAlb[pIdx] = Math.round(Math.min(1, Math.max(0, brick.albedo[cIdx * 3]!)) * 255);
            patchAlb[pIdx + 1] = Math.round(
              Math.min(1, Math.max(0, brick.albedo[cIdx * 3 + 1]!)) * 255,
            );
            patchAlb[pIdx + 2] = Math.round(
              Math.min(1, Math.max(0, brick.albedo[cIdx * 3 + 2]!)) * 255,
            );
            patchAlb[pIdx + 3] = 255;
          }
        }
      }
    }
    patchTexGeom.needsUpdate = true;
    patchTexAlb.needsUpdate = true;
    renderer.copyTextureToTexture(patchTexGeom, geomOpacityTex, null, patchDst);
    renderer.copyTextureToTexture(patchTexAlb, geomAlbedoTex, null, patchDst);

    const copyCh = (srcArr: Float32Array | null, dstSeed: THREE.DataTexture): void => {
      if (srcArr) {
        for (let pz = 0; pz < BRICK_STRIDE; pz += 1) {
          for (let py = 0; py < BRICK_STRIDE; py += 1) {
            for (let px = 0; px < BRICK_STRIDE; px += 1) {
              const cIdx = ((pz * BRICK_STRIDE + px) * BRICK_STRIDE + py) * 4;
              const pIdx = (pz * SLICE_W + py * BRICK_STRIDE + px) * 4;
              patchSh[pIdx] = srcArr[cIdx]!;
              patchSh[pIdx + 1] = srcArr[cIdx + 1]!;
              patchSh[pIdx + 2] = srcArr[cIdx + 2]!;
              patchSh[pIdx + 3] = srcArr[cIdx + 3]!;
            }
          }
        }
      } else {
        patchSh.fill(0);
      }
      patchTexSh.needsUpdate = true;
      renderer.copyTextureToTexture(patchTexSh, dstSeed, null, patchDst);
    };
    copyCh(brick ? brick.shR : null, seedRTex);
    copyCh(brick ? brick.shG : null, seedGTex);
    copyCh(brick ? brick.shB : null, seedBTex);
  };

  const propagate = (): void => {
    if (disposed) return;
    const iters = TIER_LIMITS[tier].iterations;
    const prev = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      copySeedToTarget(seedRTex, shR[0]);
      copySeedToTarget(seedGTex, shG[0]);
      copySeedToTarget(seedBTex, shB[0]);
      let src = 0;
      for (let i = 0; i < iters; i += 1) {
        const dst = 1 - src;
        const rSrc = src === 0 ? shR[0] : shR[1];
        const rDst = dst === 0 ? shR[0] : shR[1];
        const gSrc = src === 0 ? shG[0] : shG[1];
        const gDst = dst === 0 ? shG[0] : shG[1];
        const bSrc = src === 0 ? shB[0] : shB[1];
        const bDst = dst === 0 ? shB[0] : shB[1];
        propMat.uniforms.uChannelSelector!.value = 0;
        propMat.uniforms.uSrcSh!.value = rSrc.texture;
        renderer.setRenderTarget(rDst);
        renderer.render(quadScene, orthoCam);

        propMat.uniforms.uChannelSelector!.value = 1;
        propMat.uniforms.uSrcSh!.value = gSrc.texture;
        renderer.setRenderTarget(gDst);
        renderer.render(quadScene, orthoCam);

        propMat.uniforms.uChannelSelector!.value = 2;
        propMat.uniforms.uSrcSh!.value = bSrc.texture;
        renderer.setRenderTarget(bDst);
        renderer.render(quadScene, orthoCam);
        src = dst;
      }
      activeIdx = src;
    } finally {
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prev);
    }
  };

  const estimatedBytes =
    6 * ATLAS_W * ATLAS_H * 8 + // 6 RGBA16F ping-pong slices
    2 * ATLAS_W * ATLAS_H * 4 + // geomOpacity + geomAlbedo RGBA8
    3 * ATLAS_W * ATLAS_H * 16; // 3 Float32 seed textures

  return {
    atlasWidth: ATLAS_W,
    atlasHeight: ATLAS_H,
    estimatedBytes,
    activeBrickCount: () => slots.size,
    getBrickSlot: (cx, cy, cz) => slots.get(voxelGiBrickKey(cx, cy, cz)),
    getTextures: () => ({
      shR: shR[activeIdx]!.texture,
      shG: shG[activeIdx]!.texture,
      shB: shB[activeIdx]!.texture,
      geomOpacity: geomOpacityTex,
    }),
    decodeChunk: async (request) => {
      if (request.giBinPath === undefined) return [];
      const expectedPath = worldChunkFile(request.cx, request.cz, 'gi');
      if (request.giBinPath !== expectedPath) {
        throw new Error(`Voxel GI payload path mismatch: ${request.giBinPath} != ${expectedPath}`);
      }
      const bytes = await request.readBytes(request.giBinPath);
      if (!bytes || bytes.byteLength === 0) {
        throw new Error(`Voxel GI payload missing for chunk (${request.cx}, ${request.cz})`);
      }
      return decodeVoxelGiPayload(bytes, { cx: request.cx, cz: request.cz });
    },
    uploadBrick: (brick) => {
      if (disposed) return -1;
      assertUploadBrick(brick);
      const key = voxelGiBrickKey(brick.cx, brick.cy, brick.cz);
      let slot = slots.get(key);
      if (slot === undefined) {
        slot = freeSlots.pop();
        if (slot === undefined) return -1;
        slots.set(key, slot);
      }
      writeBrickSlot(slot, brick);
      return slot;
    },
    evictBrick: (cx, cy, cz) => {
      if (disposed) return false;
      const key = voxelGiBrickKey(cx, cy, cz);
      const slot = slots.get(key);
      if (slot === undefined) return false;
      slots.delete(key);
      freeSlots.push(slot);
      writeBrickSlot(slot, null);
      return true;
    },
    propagate,
    setTier: (next) => {
      if (disposed) return;
      tier = next;
    },
    warmup: () => {
      propagate();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      shR[0].dispose();
      shR[1].dispose();
      shG[0].dispose();
      shG[1].dispose();
      shB[0].dispose();
      shB[1].dispose();
      geomOpacityTex.dispose();
      geomAlbedoTex.dispose();
      seedRTex.dispose();
      seedGTex.dispose();
      seedBTex.dispose();
      patchTexGeom.dispose();
      patchTexAlb.dispose();
      patchTexSh.dispose();
      quadGeo.dispose();
      propMat.dispose();
      copyMat.dispose();
      slots.clear();
      freeSlots.length = 0;
    },
  };
};
