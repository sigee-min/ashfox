/**
 * Single residency authority for the bounded 3D voxel GI volume:
 * brick validation, slot allocation/reuse, spatial window mapping, neighboring invalidation,
 * unload, and disposal with zero per-frame staging allocations.
 */
import * as THREE from 'three';
import {
  LPV_COS_C0,
  VOXEL_GI_ATLAS_COLS,
  VOXEL_GI_ATLAS_ROWS,
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_BRICK_STRIDE,
  VOXEL_GI_CELL_COUNT,
  VOXEL_GI_MAX_RADIANCE,
  VOXEL_GI_VOL_BRICKS_X,
  VOXEL_GI_VOL_BRICKS_Y,
  VOXEL_GI_VOL_BRICKS_Z,
  VOXEL_GI_VOL_DEPTH,
  VOXEL_GI_VOL_HEIGHT,
  VOXEL_GI_VOL_WIDTH,
  decodeVoxelGiPayload,
  voxelGiBrickKey,
} from '../../../spec/voxelGi';
import { worldChunkFile } from '../../../spec/worldManifest';
import type {
  Phase2VoxelGiBrick,
  Phase2VoxelGiChunkDecoder,
} from '../temporalCamera/frame/contracts';
import { clampFiniteRadiance, volCellIndex } from './radianceVolume';

const VOLUME_MAX_BRICKS = VOXEL_GI_ATLAS_COLS * VOXEL_GI_ATLAS_ROWS;

const isFiniteBuf = (arr: Float32Array): boolean => {
  for (let i = 0; i < arr.length; i += 1) {
    if (!Number.isFinite(arr[i]!)) return false;
  }
  return true;
};

/** Fail-closed validation for bricks entering the resident 3D volume. */
const assertVoxelGiUploadBrick = (brick: Phase2VoxelGiBrick): void => {
  if (!Number.isInteger(brick.cx) || !Number.isInteger(brick.cy) || !Number.isInteger(brick.cz)) {
    throw new RangeError('Voxel GI brick coordinates must be integers');
  }
  if (brick.valid === false) throw new Error('Voxel GI brick marked invalid');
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
  const n = VOXEL_GI_CELL_COUNT;
  if (
    brick.opacity.length !== n ||
    brick.transmittance.length !== n ||
    brick.skyVisibility.length !== n ||
    brick.albedo.length !== n * 3 ||
    brick.shR.length !== n * 4 ||
    brick.shG.length !== n * 4 ||
    brick.shB.length !== n * 4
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

/** Canonical `AGIB` v1 chunk payload decoder preserving world scale and negative origins. */
export const decodeVoxelGiChunk: Phase2VoxelGiChunkDecoder = async (input) => {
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

interface ResidentBrickEntry {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly slot: number;
  brick: Phase2VoxelGiBrick;
}

const make3DTexture = (
  data: Uint8Array | Float32Array,
  type: THREE.TextureDataType,
): THREE.Data3DTexture => {
  const tex = new THREE.Data3DTexture(
    data,
    VOXEL_GI_VOL_WIDTH,
    VOXEL_GI_VOL_HEIGHT,
    VOXEL_GI_VOL_DEPTH,
  );
  tex.format = THREE.RGBAFormat;
  tex.type = type;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
};

const writeBrickInto3D = (
  albedoOpacityData: Uint8Array,
  baseRadData: Uint8Array | Float32Array,
  isHalfFloat: boolean,
  radianceEncodeScale: number,
  origin: readonly [number, number, number],
  brick: Phase2VoxelGiBrick | null,
  cx: number,
  cy: number,
  cz: number,
): boolean => {
  const [lx0, ly0, lz0] = [
    (cx - origin[0]) * VOXEL_GI_BRICK_CORE,
    (cy - origin[1]) * VOXEL_GI_BRICK_CORE,
    (cz - origin[2]) * VOXEL_GI_BRICK_CORE,
  ];
  if (
    lx0 < 0 ||
    ly0 < 0 ||
    lz0 < 0 ||
    lx0 + VOXEL_GI_BRICK_CORE > VOXEL_GI_VOL_WIDTH ||
    ly0 + VOXEL_GI_BRICK_CORE > VOXEL_GI_VOL_HEIGHT ||
    lz0 + VOXEL_GI_BRICK_CORE > VOXEL_GI_VOL_DEPTH
  ) {
    return false;
  }
  const maskScale = brick?.staticBounceExcluded === false ? 0 : 1;
  const maxRad = VOXEL_GI_MAX_RADIANCE;
  for (let czLocal = 0; czLocal < VOXEL_GI_BRICK_CORE; czLocal += 1) {
    const pz = czLocal + VOXEL_GI_BRICK_HALO;
    for (let cyLocal = 0; cyLocal < VOXEL_GI_BRICK_CORE; cyLocal += 1) {
      const py = cyLocal + VOXEL_GI_BRICK_HALO;
      for (let cxLocal = 0; cxLocal < VOXEL_GI_BRICK_CORE; cxLocal += 1) {
        const px = cxLocal + VOXEL_GI_BRICK_HALO;
        const vOff =
          volCellIndex(
            lx0 + cxLocal,
            ly0 + cyLocal,
            lz0 + czLocal,
            VOXEL_GI_VOL_WIDTH,
            VOXEL_GI_VOL_HEIGHT,
          ) * 4;
        if (!brick) {
          albedoOpacityData[vOff] = albedoOpacityData[vOff + 1] = albedoOpacityData[vOff + 2] = 0;
          albedoOpacityData[vOff + 3] = 0;
          baseRadData[vOff] = baseRadData[vOff + 1] = baseRadData[vOff + 2] = 0;
          baseRadData[vOff + 3] = 0;
          continue;
        }
        const cIdx = (pz * VOXEL_GI_BRICK_STRIDE + px) * VOXEL_GI_BRICK_STRIDE + py;
        const effOp = Math.min(
          1,
          Math.max(0, brick.opacity[cIdx]! * (1 - brick.transmittance[cIdx]!)),
        );
        albedoOpacityData[vOff] = Math.round(
          Math.min(1, Math.max(0, brick.albedo[cIdx * 3]!)) * 255,
        );
        albedoOpacityData[vOff + 1] = Math.round(
          Math.min(1, Math.max(0, brick.albedo[cIdx * 3 + 1]!)) * 255,
        );
        albedoOpacityData[vOff + 2] = Math.round(
          Math.min(1, Math.max(0, brick.albedo[cIdx * 3 + 2]!)) * 255,
        );
        albedoOpacityData[vOff + 3] = Math.round(effOp * 255);
        const r = clampFiniteRadiance(brick.shR[cIdx * 4]! * LPV_COS_C0 * maskScale, maxRad);
        const g = clampFiniteRadiance(brick.shG[cIdx * 4]! * LPV_COS_C0 * maskScale, maxRad);
        const b = clampFiniteRadiance(brick.shB[cIdx * 4]! * LPV_COS_C0 * maskScale, maxRad);
        const sky = Math.min(1, Math.max(0, brick.skyVisibility[cIdx]!));
        if (isHalfFloat) {
          baseRadData[vOff] = r;
          baseRadData[vOff + 1] = g;
          baseRadData[vOff + 2] = b;
          baseRadData[vOff + 3] = sky;
        } else {
          baseRadData[vOff] = Math.round(r * radianceEncodeScale * 255);
          baseRadData[vOff + 1] = Math.round(g * radianceEncodeScale * 255);
          baseRadData[vOff + 2] = Math.round(b * radianceEncodeScale * 255);
          baseRadData[vOff + 3] = Math.round(sky * 255);
        }
      }
    }
  }
  return true;
};

/**
 * Single residency store managing brick slots, 3D spatial window origin, neighbor invalidation,
 * GPU 3D volume textures, and clean teardown.
 */
export class VoxelGiVolumeResidency {
  readonly albedoOpacityData: Uint8Array;
  readonly baseRadianceData: Uint8Array | Float32Array;
  readonly albedoOpacityTex: THREE.Data3DTexture;
  readonly baseRadianceTex: THREE.Data3DTexture;
  readonly slotMapData: Float32Array;
  readonly slotMapTex: THREE.DataTexture;
  private readonly entries = new Map<string, ResidentBrickEntry>();
  private readonly freeSlots: number[] = [];
  private readonly originBrick: [number, number, number] = [0, 0, 0];
  private hasWindowOrigin = false;
  private dirtyCount = 0;

  constructor(
    private readonly isHalfFloat: boolean,
    private readonly radianceEncodeScale: number,
  ) {
    const texels = VOXEL_GI_VOL_WIDTH * VOXEL_GI_VOL_HEIGHT * VOXEL_GI_VOL_DEPTH;
    this.albedoOpacityData = new Uint8Array(texels * 4);
    this.baseRadianceData = isHalfFloat ? new Float32Array(texels * 4) : new Uint8Array(texels * 4);
    this.albedoOpacityTex = make3DTexture(this.albedoOpacityData, THREE.UnsignedByteType);
    this.baseRadianceTex = make3DTexture(
      this.baseRadianceData,
      isHalfFloat ? THREE.FloatType : THREE.UnsignedByteType,
    );
    this.slotMapData = new Float32Array(VOLUME_MAX_BRICKS * 4);
    this.slotMapTex = new THREE.DataTexture(
      this.slotMapData,
      VOLUME_MAX_BRICKS,
      1,
      THREE.RGBAFormat,
      THREE.FloatType,
    );
    this.slotMapTex.minFilter = THREE.NearestFilter;
    this.slotMapTex.magFilter = THREE.NearestFilter;
    this.slotMapTex.generateMipmaps = false;
    this.slotMapTex.needsUpdate = true;
    for (let i = VOLUME_MAX_BRICKS - 1; i >= 0; i -= 1) this.freeSlots.push(i);
  }

  getOriginBrick(): readonly [number, number, number] {
    return this.originBrick;
  }

  activeBrickCount(): number {
    return this.entries.size;
  }

  getBrickSlot(cx: number, cy: number, cz: number): number | undefined {
    return this.entries.get(voxelGiBrickKey(cx, cy, cz))?.slot;
  }

  consumeDirty(): boolean {
    const had = this.dirtyCount > 0;
    this.dirtyCount = 0;
    return had;
  }

  private fitsWindow(cx: number, cy: number, cz: number): boolean {
    return (
      cx >= this.originBrick[0] &&
      cx < this.originBrick[0] + VOXEL_GI_VOL_BRICKS_X &&
      cy >= this.originBrick[1] &&
      cy < this.originBrick[1] + VOXEL_GI_VOL_BRICKS_Y &&
      cz >= this.originBrick[2] &&
      cz < this.originBrick[2] + VOXEL_GI_VOL_BRICKS_Z
    );
  }

  private recenterWindow(cx: number, cy: number, cz: number): void {
    let [minX, minY, minZ] = [cx, cy, cz];
    let [maxX, maxY, maxZ] = [cx, cy, cz];
    for (const e of this.entries.values()) {
      minX = Math.min(minX, e.cx);
      minY = Math.min(minY, e.cy);
      minZ = Math.min(minZ, e.cz);
      maxX = Math.max(maxX, e.cx);
      maxY = Math.max(maxY, e.cy);
      maxZ = Math.max(maxZ, e.cz);
    }
    this.originBrick[0] = Math.floor((minX + maxX - VOXEL_GI_VOL_BRICKS_X + 1) * 0.5);
    this.originBrick[1] = Math.floor((minY + maxY - VOXEL_GI_VOL_BRICKS_Y + 1) * 0.5);
    this.originBrick[2] = Math.floor((minZ + maxZ - VOXEL_GI_VOL_BRICKS_Z + 1) * 0.5);
    this.hasWindowOrigin = true;
    this.albedoOpacityData.fill(0);
    this.baseRadianceData.fill(0);
    for (const e of this.entries.values()) {
      writeBrickInto3D(
        this.albedoOpacityData,
        this.baseRadianceData,
        this.isHalfFloat,
        this.radianceEncodeScale,
        this.originBrick,
        e.brick,
        e.cx,
        e.cy,
        e.cz,
      );
    }
  }

  uploadBrick(brick: Phase2VoxelGiBrick): number {
    assertVoxelGiUploadBrick(brick);
    const key = voxelGiBrickKey(brick.cx, brick.cy, brick.cz);
    let entry = this.entries.get(key);
    if (!entry) {
      const slot = this.freeSlots.pop();
      if (slot === undefined) return -1;
      entry = { cx: brick.cx, cy: brick.cy, cz: brick.cz, slot, brick };
      this.entries.set(key, entry);
    } else {
      entry.brick = brick;
    }
    const off = entry.slot * 4;
    this.slotMapData[off] = brick.cx;
    this.slotMapData[off + 1] = brick.cy;
    this.slotMapData[off + 2] = brick.cz;
    // 0 = empty, 0.5 = active with static bounce already baked (mask packed GI RGB), 1 = active GI.
    this.slotMapData[off + 3] = brick.staticBounceExcluded === false ? 0.5 : 1;
    this.slotMapTex.needsUpdate = true;

    if (!this.hasWindowOrigin || !this.fitsWindow(brick.cx, brick.cy, brick.cz)) {
      this.recenterWindow(brick.cx, brick.cy, brick.cz);
    } else {
      writeBrickInto3D(
        this.albedoOpacityData,
        this.baseRadianceData,
        this.isHalfFloat,
        this.radianceEncodeScale,
        this.originBrick,
        brick,
        brick.cx,
        brick.cy,
        brick.cz,
      );
    }
    this.albedoOpacityTex.needsUpdate = true;
    this.baseRadianceTex.needsUpdate = true;
    this.dirtyCount += 1;
    return entry.slot;
  }

  evictBrick(cx: number, cy: number, cz: number): boolean {
    const key = voxelGiBrickKey(cx, cy, cz);
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this.freeSlots.push(entry.slot);
    const off = entry.slot * 4;
    this.slotMapData[off] = this.slotMapData[off + 1] = this.slotMapData[off + 2] = 0;
    this.slotMapData[off + 3] = 0;
    this.slotMapTex.needsUpdate = true;
    writeBrickInto3D(
      this.albedoOpacityData,
      this.baseRadianceData,
      this.isHalfFloat,
      this.radianceEncodeScale,
      this.originBrick,
      null,
      cx,
      cy,
      cz,
    );
    this.albedoOpacityTex.needsUpdate = true;
    this.baseRadianceTex.needsUpdate = true;
    if (this.entries.size === 0) this.hasWindowOrigin = false;
    this.dirtyCount += 1;
    return true;
  }

  dispose(): void {
    this.entries.clear();
    this.freeSlots.length = 0;
    this.hasWindowOrigin = false;
    this.dirtyCount = 0;
    this.albedoOpacityTex.dispose();
    this.baseRadianceTex.dispose();
    this.slotMapTex.dispose();
  }
}
