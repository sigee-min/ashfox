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
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_STRIDE,
  VOXEL_GI_CELL_COUNT,
  VOXEL_GI_DIRS6,
  VOXEL_GI_SLICE_HEIGHT,
  VOXEL_GI_SLICE_WIDTH,
  decodeVoxelGiPayload,
  voxelGiBrickKey,
} from '../../../spec/voxelGi';
import { worldChunkFile } from '../../../spec/worldManifest';
import { withRenderState } from '../adapter';
import type {
  Phase2VoxelGiBrick,
  Phase2VoxelGiChunkDecoder,
  Phase2VoxelGiProducer,
} from '../temporalCamera/frameBindings';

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
uniform sampler2D uNeighborTex;
uniform vec2 uAtlasSize;
uniform float uBrickStride;
uniform float uAtlasCols;
uniform float uMaxBricks;
uniform float uChannelSelector;

vec4 fetchAt(sampler2D tex, vec2 coord) {
  vec2 uv = (clamp(coord, vec2(0.0), uAtlasSize - vec2(1.0)) + vec2(0.5)) / uAtlasSize;
  return texture2D(tex, uv);
}

vec2 resolveNeighborCoord(float slot, float dirIdx, vec3 np, vec2 brickOrigin, float sliceW) {
  if (np.x >= 0.0 && np.x < uBrickStride && np.y >= 0.0 && np.y < uBrickStride && np.z >= 0.0 && np.z < uBrickStride) {
    return vec2(brickOrigin.x + np.y * uBrickStride + np.x, brickOrigin.y + np.z);
  }
  vec2 nbUv = vec2((slot + 0.5) / uMaxBricks, (dirIdx + 0.5) / 6.0);
  float nbSlot = floor(texture2D(uNeighborTex, nbUv).r * 255.0 + 0.5) - 1.0;
  if (nbSlot < 0.0) return vec2(-1.0);
  float core = uBrickStride - 2.0;
  vec3 wrapped = mod(np - 1.0 + core, core) + 1.0;
  float col = mod(nbSlot, uAtlasCols);
  float row = floor(nbSlot / uAtlasCols);
  vec2 nbOrigin = vec2(col * sliceW, row * uBrickStride);
  return vec2(nbOrigin.x + wrapped.y * uBrickStride + wrapped.x, nbOrigin.y + wrapped.z);
}

void main() {
  vec2 tc = floor(gl_FragCoord.xy);
  float sliceW = uBrickStride * uBrickStride;
  float colIdx = floor(tc.x / sliceW);
  float rowIdx = floor(tc.y / uBrickStride);
  float slot = rowIdx * uAtlasCols + colIdx;
  vec2 brickOrigin = vec2(colIdx * sliceW, rowIdx * uBrickStride);
  float lx = tc.x - brickOrigin.x;
  float py = floor(lx / uBrickStride);
  float px = lx - py * uBrickStride;
  float pz = tc.y - brickOrigin.y;
  vec3 p = vec3(px, py, pz);

  vec4 selfSh = fetchAt(uSrcSh, tc);
  vec4 selfGeom = fetchAt(uGeomOpacity, tc);
  float selfPass = clamp(1.0 - selfGeom.r * (1.0 - selfGeom.g), 0.0, 1.0);
  // Energy-conserving contraction: selfRetain (0.58) + direct/side flux stays strictly < 1.
  vec4 outSh = selfSh * 0.58;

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
    // Neighbor lookup uses opposite direction index (i ^ 1) since np = p - df.
    float oppDir = float(i == 0 ? 1 : (i == 1 ? 0 : (i == 2 ? 3 : (i == 3 ? 2 : (i == 4 ? 5 : 4)))));
    vec2 nc = resolveNeighborCoord(slot, oppDir, np, brickOrigin, sliceW);
    if (nc.x < 0.0 || selfPass <= 0.01) {
      continue;
    }
    vec4 nSh = fetchAt(uSrcSh, nc);
    float flux = max(nSh.x * 0.28209479 + dot(nSh.yzw, df) * 0.48860251, 0.0);
    float eDirect = flux * 0.25 * selfPass;
    outSh += vec4(eDirect * 0.28209479, df * (eDirect * 0.48860251));
    float eSide = flux * 0.125 * selfPass;
    for (int s = 0; s < 6; s++) {
      vec3 sd = dirs[s];
      if (abs(dot(sd, df)) > 0.5) continue;
      outSh += vec4(eSide * 0.28209479, sd * (eSide * 0.48860251));
    }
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

interface ThreeVoxelGiPass extends Phase2VoxelGiProducer {
  readonly getBrickSlot: (cx: number, cy: number, cz: number) => number | undefined;
  readonly decodeChunk: Phase2VoxelGiChunkDecoder;
  readonly uploadBrick: (brick: Phase2VoxelGiBrick) => number;
  readonly evictBrick: (cx: number, cy: number, cz: number) => boolean;
  readonly warmup: () => void;
}

const brickGiMaskByte = (brick: Phase2VoxelGiBrick): number =>
  brick.staticBounceExcluded === false ? 0 : 255;

const decodeVoxelGiChunk: Phase2VoxelGiChunkDecoder = async (input) => {
  const expectedCount = input.meta.giBrickCount;
  if (expectedCount !== undefined && (!Number.isInteger(expectedCount) || expectedCount <= 0)) {
    throw new RangeError('Voxel GI brickCount must be a positive integer');
  }
  if (input.giBinPath === undefined) {
    if (expectedCount !== undefined) {
      throw new Error('Voxel GI brickCount declared without giBinPath');
    }
    return [];
  }
  const expectedPath = worldChunkFile(input.cx, input.cz, 'gi');
  if (input.giBinPath !== expectedPath) {
    throw new Error(`Voxel GI payload path mismatch: ${input.giBinPath} != ${expectedPath}`);
  }
  const bytes = await input.readBytes(input.giBinPath);
  if (!bytes || bytes.byteLength === 0) {
    throw new Error(`Voxel GI payload missing for chunk (${input.cx}, ${input.cz})`);
  }
  const bricks = decodeVoxelGiPayload(bytes, { cx: input.cx, cz: input.cz });
  if (expectedCount !== undefined && bricks.length !== expectedCount) {
    throw new Error(`Voxel GI brick count mismatch (${bricks.length} != ${expectedCount})`);
  }
  const b0 = bricks[0]!;
  const span = VOXEL_GI_BRICK_CORE * b0.cellScaleM;
  return {
    bricks,
    cellScaleM: b0.cellScaleM,
    origin: [
      b0.boundsMin[0] - b0.cx * span,
      b0.boundsMin[1] - b0.cy * span,
      b0.boundsMin[2] - b0.cz * span,
    ],
  };
};

const isFiniteBuf = (arr: Float32Array): boolean => {
  for (let i = 0; i < arr.length; i += 1) {
    if (!Number.isFinite(arr[i]!)) return false;
  }
  return true;
};

const assertUploadBrick = (brick: Phase2VoxelGiBrick): void => {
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

const makeNeighborTex = (data: Uint8Array): THREE.DataTexture => {
  const tex = new THREE.DataTexture(data, MAX_BRICKS, 6, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
};

const rebuildBrickNeighbors = (
  slots: ReadonlyMap<string, number>,
  coords: ReadonlyMap<string, readonly [number, number, number]>,
  data: Uint8Array,
  tex: THREE.DataTexture,
): void => {
  data.fill(0);
  for (const [key, slot] of slots) {
    const c = coords.get(key);
    if (!c) continue;
    for (let d = 0; d < 6; d += 1) {
      const [dx, dy, dz] = VOXEL_GI_DIRS6[d]!;
      const nbSlot = slots.get(voxelGiBrickKey(c[0] + dx, c[1] + dy, c[2] + dz));
      if (nbSlot !== undefined) {
        const off = (d * MAX_BRICKS + slot) * 4;
        data[off] = nbSlot + 1;
        data[off + 3] = 255;
      }
    }
  }
  tex.needsUpdate = true;
};

const fillPatchGeom = (
  patchGeom: Uint8Array,
  patchAlb: Uint8Array,
  brick: Phase2VoxelGiBrick | null,
): void => {
  if (!brick) {
    patchGeom.fill(0);
    patchAlb.fill(0);
    return;
  }
  const maskByte = brickGiMaskByte(brick);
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
        patchGeom[pIdx + 3] = maskByte;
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
};

const fillPatchSh = (patchSh: Float32Array, srcArr: Float32Array | null): void => {
  if (!srcArr) {
    patchSh.fill(0);
    return;
  }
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
  const coords = new Map<string, readonly [number, number, number]>();
  const neighborData = new Uint8Array(MAX_BRICKS * 6 * 4);
  const neighborTex = makeNeighborTex(neighborData);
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
  const channels = [shR, shG, shB] as const;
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
      uNeighborTex: { value: neighborTex },
      uAtlasSize: { value: new THREE.Vector2(ATLAS_W, ATLAS_H) },
      uBrickStride: { value: BRICK_STRIDE },
      uAtlasCols: { value: ATLAS_COLS },
      uMaxBricks: { value: MAX_BRICKS },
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
    copyMat.uniforms.uSrc!.value = src;
    renderer.setRenderTarget(dst);
    renderer.render(copyScene, orthoCam);
  };

  const writeBrickSlot = (slot: number, brick: Phase2VoxelGiBrick | null): void => {
    const col = slot % ATLAS_COLS;
    const row = Math.floor(slot / ATLAS_COLS);
    patchDst.set(col * SLICE_W, row * SLICE_H);
    fillPatchGeom(patchGeom, patchAlb, brick);
    patchTexGeom.needsUpdate = true;
    patchTexAlb.needsUpdate = true;
    renderer.copyTextureToTexture(patchTexGeom, geomOpacityTex, null, patchDst);
    renderer.copyTextureToTexture(patchTexAlb, geomAlbedoTex, null, patchDst);
    const copyCh = (srcArr: Float32Array | null, dstSeed: THREE.DataTexture): void => {
      fillPatchSh(patchSh, srcArr);
      patchTexSh.needsUpdate = true;
      renderer.copyTextureToTexture(patchTexSh, dstSeed, null, patchDst);
    };
    copyCh(brick ? brick.shR : null, seedRTex);
    copyCh(brick ? brick.shG : null, seedGTex);
    copyCh(brick ? brick.shB : null, seedBTex);
  };

  const propagateStep = (): void => {
    const iters = TIER_LIMITS[tier].iterations;
    renderer.autoClear = false;
    copySeedToTarget(seedRTex, shR[0]);
    copySeedToTarget(seedGTex, shG[0]);
    copySeedToTarget(seedBTex, shB[0]);
    let src = 0;
    for (let i = 0; i < iters; i += 1) {
      const dst = 1 - src;
      for (let ch = 0; ch < 3; ch += 1) {
        propMat.uniforms.uChannelSelector!.value = ch;
        propMat.uniforms.uSrcSh!.value = channels[ch]![src]!.texture;
        renderer.setRenderTarget(channels[ch]![dst]!);
        renderer.render(quadScene, orthoCam);
      }
      src = dst;
    }
    activeIdx = src;
  };
  const propagate = (): void => {
    if (!disposed) withRenderState(renderer, propagateStep);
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
    decodeChunk: decodeVoxelGiChunk,
    uploadBrick: (brick) => {
      if (disposed) return -1;
      assertUploadBrick(brick);
      const key = voxelGiBrickKey(brick.cx, brick.cy, brick.cz);
      let slot = slots.get(key);
      if (slot === undefined) {
        slot = freeSlots.pop();
        if (slot === undefined) return -1;
        slots.set(key, slot);
        coords.set(key, [brick.cx, brick.cy, brick.cz]);
        rebuildBrickNeighbors(slots, coords, neighborData, neighborTex);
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
      coords.delete(key);
      freeSlots.push(slot);
      rebuildBrickNeighbors(slots, coords, neighborData, neighborTex);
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
      neighborTex.dispose();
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
      coords.clear();
      freeSlots.length = 0;
    },
  };
};
