import * as THREE from 'three';

/** Samples the highest occluder Y at world `(wx, wz)` (roof, bridge, canopy, or ground). */
export type WeatherOcclusionHeightQuery = (wx: number, wz: number) => number;

export interface WeatherOcclusionStats {
  readonly allocated: boolean;
  readonly resolution: number;
  readonly spanM: number;
  readonly cellSizeM: number;
  readonly originX: number;
  readonly originZ: number;
  readonly updates: number;
}

export const WEATHER_OCCLUSION_RES = 64;
export const WEATHER_OCCLUSION_SPAN_M = 32;
export const WEATHER_OCCLUSION_CELL_M = WEATHER_OCCLUSION_SPAN_M / WEATHER_OCCLUSION_RES;
const MAX_SPLASH_SLOPE_M = 0.75;
const HEIGHT_MIN_DEFAULT = -32;
const HEIGHT_MAX_DEFAULT = 160;
const OCCLUDER_MARGIN_M = 0.05;

function clampUnit(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/**
 * Lazy-allocated low-resolution top-down precipitation occlusion map around the camera.
 *
 * Stores packed 16-bit occluder height in `RG`, up-facing surface mask in `B`, and valid flag in
 * `A`. Re-bakes only when the camera crosses a cell boundary or when marked dirty (e.g. chunk
 * load/unload), never every frame.
 */
export class WeatherOcclusionMap {
  private readonly res: number;
  private readonly spanM: number;
  private readonly cellSizeM: number;
  private readonly initHeightMin: number;
  private readonly initHeightMax: number;
  private heightMin: number;
  private heightMax: number;
  private heightSpan: number;
  private queryHeight?: WeatherOcclusionHeightQuery;
  private data?: Uint8Array;
  private heights?: Float32Array;
  private texture?: THREE.DataTexture;
  private lastCellX = NaN;
  private lastCellZ = NaN;
  private originX = 0;
  private originZ = 0;
  private updates = 0;
  private dirty = true;

  constructor(options?: {
    readonly resolution?: number;
    readonly spanM?: number;
    readonly heightRange?: readonly [number, number];
    readonly queryHeight?: WeatherOcclusionHeightQuery;
  }) {
    this.res = Math.max(8, Math.round(options?.resolution ?? WEATHER_OCCLUSION_RES));
    this.spanM = Math.max(8, options?.spanM ?? WEATHER_OCCLUSION_SPAN_M);
    this.cellSizeM = this.spanM / this.res;
    const minY = options?.heightRange?.[0] ?? HEIGHT_MIN_DEFAULT;
    const maxY = options?.heightRange?.[1] ?? HEIGHT_MAX_DEFAULT;
    this.initHeightMin = Number.isFinite(minY) ? minY : HEIGHT_MIN_DEFAULT;
    this.initHeightMax = Math.max(
      this.initHeightMin + 1,
      Number.isFinite(maxY) ? maxY : HEIGHT_MAX_DEFAULT,
    );
    this.heightMin = this.initHeightMin;
    this.heightMax = this.initHeightMax;
    this.heightSpan = this.heightMax - this.heightMin;
    this.queryHeight = options?.queryHeight;
  }

  isAllocated(): boolean {
    return this.texture !== undefined;
  }

  getTexture(): THREE.DataTexture | undefined {
    return this.texture;
  }

  getOriginX(): number {
    return this.originX;
  }

  getOriginZ(): number {
    return this.originZ;
  }

  getSpanM(): number {
    return this.spanM;
  }

  getHeightMin(): number {
    return this.heightMin;
  }

  getHeightSpan(): number {
    return this.heightSpan;
  }

  getHeightRange(): readonly [number, number] {
    return [this.heightMin, this.heightSpan];
  }

  setQueryHeight(query: WeatherOcclusionHeightQuery | undefined): void {
    this.queryHeight = query;
    this.dirty = true;
  }

  markDirty(): void {
    this.dirty = true;
  }

  /**
   * Ensures the occlusion map is allocated and up to date for `(camX, camZ)`.
   * Returns `true` when the map was re-baked on this call.
   */
  update(camX: number, camZ: number): boolean {
    const cellX = Math.floor(camX / this.cellSizeM);
    const cellZ = Math.floor(camZ / this.cellSizeM);
    if (this.texture && !this.dirty && cellX === this.lastCellX && cellZ === this.lastCellZ) {
      return false;
    }
    this.ensureAllocated();
    this.lastCellX = cellX;
    this.lastCellZ = cellZ;
    this.originX = cellX * this.cellSizeM - this.spanM * 0.5;
    this.originZ = cellZ * this.cellSizeM - this.spanM * 0.5;
    this.dirty = false;
    this.bakeColumns();
    this.updates += 1;
    return true;
  }

  /** Samples the packed GPU occluder height at `(wx, wz)`, or `-Infinity` if outside/unallocated. */
  sampleHeight(wx: number, wz: number): number {
    if (!this.data) return -Infinity;
    const gx = Math.floor((wx - this.originX) / this.cellSizeM);
    const gz = Math.floor((wz - this.originZ) / this.cellSizeM);
    if (gx < 0 || gx >= this.res || gz < 0 || gz >= this.res) return -Infinity;
    const base = (gz * this.res + gx) * 4;
    if (this.data[base + 3]! <= 127) return -Infinity;
    const normH = (this.data[base]! * 256 + this.data[base + 1]!) / 65535;
    return this.heightMin + normH * this.heightSpan;
  }

  /** Returns `true` when `(wx, wy, wz)` lies beneath a baked roof, bridge, or canopy column. */
  isOccludedAt(wx: number, wy: number, wz: number): boolean {
    const topY = this.sampleHeight(wx, wz);
    return Number.isFinite(topY) && wy < topY + OCCLUDER_MARGIN_M;
  }

  /** Returns `true` when the baked column at `(wx, wz)` is a valid up-facing splash surface. */
  isSplashSurfaceAt(wx: number, wz: number): boolean {
    if (!this.data) return false;
    const gx = Math.floor((wx - this.originX) / this.cellSizeM);
    const gz = Math.floor((wz - this.originZ) / this.cellSizeM);
    if (gx < 0 || gx >= this.res || gz < 0 || gz >= this.res) return false;
    const base = (gz * this.res + gx) * 4;
    return this.data[base + 3]! > 127 && this.data[base + 2]! > 127;
  }

  getStats(): WeatherOcclusionStats {
    return {
      allocated: this.texture !== undefined,
      resolution: this.res,
      spanM: this.spanM,
      cellSizeM: this.cellSizeM,
      originX: this.originX,
      originZ: this.originZ,
      updates: this.updates,
    };
  }

  reset(): void {
    this.heightMin = this.initHeightMin;
    this.heightMax = this.initHeightMax;
    this.heightSpan = this.heightMax - this.heightMin;
    this.lastCellX = NaN;
    this.lastCellZ = NaN;
    this.dirty = true;
  }

  dispose(): void {
    this.texture?.dispose();
    this.texture = undefined;
    this.data = undefined;
    this.heights = undefined;
    this.heightMin = this.initHeightMin;
    this.heightMax = this.initHeightMax;
    this.heightSpan = this.heightMax - this.heightMin;
    this.lastCellX = NaN;
    this.lastCellZ = NaN;
    this.dirty = true;
  }

  private ensureAllocated(): void {
    if (this.texture) return;
    const count = this.res * this.res;
    this.data = new Uint8Array(count * 4);
    this.heights = new Float32Array(count);
    const tex = new THREE.DataTexture(
      this.data,
      this.res,
      this.res,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    tex.minFilter = THREE.NearestFilter;
    tex.magFilter = THREE.NearestFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.flipY = false;
    this.texture = tex;
  }

  private bakeColumns(): void {
    const heights = this.heights!;
    const data = this.data!;
    const query = this.queryHeight;
    const res = this.res;
    const cell = this.cellSizeM;
    let bakedMin = this.heightMin;
    let bakedMax = this.heightMax;
    for (let gz = 0; gz < res; gz += 1) {
      const wz = this.originZ + (gz + 0.5) * cell;
      const rowOff = gz * res;
      for (let gx = 0; gx < res; gx += 1) {
        const wx = this.originX + (gx + 0.5) * cell;
        const h = query ? query(wx, wz) : -Infinity;
        if (Number.isFinite(h)) {
          heights[rowOff + gx] = h;
          if (h < bakedMin) bakedMin = h;
          if (h > bakedMax) bakedMax = h;
        } else {
          heights[rowOff + gx] = -Infinity;
        }
      }
    }
    this.heightMin = bakedMin;
    this.heightMax = Math.max(bakedMin + 1, bakedMax);
    this.heightSpan = this.heightMax - this.heightMin;
    this.packTexels(heights, data);
    this.texture!.needsUpdate = true;
  }

  private packTexels(heights: Float32Array, data: Uint8Array): void {
    const res = this.res;
    const invSpan = 1 / this.heightSpan;
    for (let gz = 0; gz < res; gz += 1) {
      const rowOff = gz * res;
      for (let gx = 0; gx < res; gx += 1) {
        const idx = rowOff + gx;
        const h = heights[idx]!;
        const base = idx * 4;
        if (!Number.isFinite(h)) {
          data[base] = 0;
          data[base + 1] = 0;
          data[base + 2] = 0;
          data[base + 3] = 0;
          continue;
        }
        const u16 = Math.round(clampUnit((h - this.heightMin) * invSpan) * 65535);
        data[base] = (u16 >>> 8) & 255;
        data[base + 1] = u16 & 255;
        data[base + 2] = this.isCellUpFacing(heights, gx, gz, h) ? 255 : 0;
        data[base + 3] = 255;
      }
    }
  }

  private isCellUpFacing(heights: Float32Array, gx: number, gz: number, h: number): boolean {
    const res = this.res;
    const xL = gx > 0 ? heights[gz * res + gx - 1]! : h;
    const xR = gx + 1 < res ? heights[gz * res + gx + 1]! : h;
    const zD = gz > 0 ? heights[(gz - 1) * res + gx]! : h;
    const zU = gz + 1 < res ? heights[(gz + 1) * res + gx]! : h;
    const dx = Number.isFinite(xL) && Number.isFinite(xR) ? Math.abs(xR - xL) * 0.5 : 0;
    const dz = Number.isFinite(zD) && Number.isFinite(zU) ? Math.abs(zU - zD) * 0.5 : 0;
    return Math.max(dx, dz) <= MAX_SPLASH_SLOPE_M;
  }
}
