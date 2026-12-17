import { createMeshBatchBuffers, finalizeMeshBatchBuffers } from './atlasDemote';
import { structureTileTextureId } from './atlasSheet';
import { type BakedBatchLayer } from './lightBake';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from '../../../model/scene';
import {
  type StructureBakedBatch,
  type StructureGrid,
  type StructureLightingField,
} from '../contract';
import { type BlockDescriptor } from '../tiles';
import { type CachedBlockState } from './atlasTiles';
import type { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';

export interface BatchDraft {
  readonly layer: BakedBatchLayer;
  readonly tileId: string;
  readonly textureId: string;
  readonly positions: GrowableFloat64;
  readonly normals: GrowableFloat64;
  readonly uvs: GrowableFloat64;
  readonly colors: GrowableFloat64;
  readonly indices: GrowableUint32;
}

export const createBatchDraft = (
  layer: BakedBatchLayer,
  tileId: string,
  textureId: string,
): BatchDraft => ({
  layer,
  tileId,
  textureId,
  ...createMeshBatchBuffers(),
});

export const finalizeBatchDraft = (batch: BatchDraft, originY = 0): StructureBakedBatch => ({
  layer: batch.layer,
  textureId: batch.textureId,
  ...finalizeMeshBatchBuffers(batch, originY),
  pomBounds: [],
});

export interface NonFullScratch {
  readonly from: [number, number, number];
  readonly to: [number, number, number];
  readonly uvs: number[];
  readonly colors: number[];
}

export const writeSpecBoxBounds = (
  from: [number, number, number],
  to: [number, number, number],
  pos: readonly [number, number, number],
  spec: {
    readonly from: readonly [number, number, number];
    readonly to: readonly [number, number, number];
  },
  hw: number,
  hd: number,
): void => {
  from[0] = pos[0] + spec.from[0] / 16 - hw;
  from[1] = pos[1] + spec.from[1] / 16;
  from[2] = pos[2] + spec.from[2] / 16 - hd;
  to[0] = pos[0] + spec.to[0] / 16 - hw;
  to[1] = pos[1] + spec.to[1] / 16;
  to[2] = pos[2] + spec.to[2] / 16 - hd;
};

export interface MeshCtx {
  readonly grid: StructureGrid;
  readonly descriptors: readonly BlockDescriptor[];
  readonly parsedStates: readonly CachedBlockState[];
  readonly lighting: StructureLightingField;
  readonly maxY: number;
  readonly batches: BatchStore;
}

/** Owns the primary key-indexed batch map and per-layer tile lookup index. */
export class BatchStore {
  readonly batches = new Map<string, BatchDraft>();
  private readonly byLayer: Record<BakedBatchLayer, Map<string, BatchDraft>> = {
    opaque: new Map(),
    cutout: new Map(),
    emissive: new Map(),
    translucent: new Map(),
  };

  get(layer: BakedBatchLayer, tileId: string): BatchDraft {
    const byTile = this.byLayer[layer];
    let batch = byTile.get(tileId);
    if (batch) return batch;
    const textureId = structureTileTextureId(layer, tileId);
    const key = `${layer}:${textureId}`;
    batch = this.batches.get(key);
    if (!batch) {
      batch = createBatchDraft(layer, tileId, textureId);
      this.batches.set(key, batch);
    }
    byTile.set(tileId, batch);
    return batch;
  }

  getOrCreateRaw(key: string, create: () => BatchDraft): BatchDraft {
    let batch = this.batches.get(key);
    if (!batch) {
      batch = create();
      this.batches.set(key, batch);
    }
    return batch;
  }

  values(): IterableIterator<BatchDraft> {
    return this.batches.values();
  }
}

export const pushQuad = (
  batch: BatchDraft,
  dir: CubeFaceDirection,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  uvs: readonly number[],
  colors: readonly number[],
  flip: boolean,
): void => {
  const base = batch.positions.length / 3;
  const { corners: t, normal: n } = CUBE_FACE_FRAMES[dir];
  const [fx, fy, fz] = from;
  const [tx, ty, tz] = to;
  const [nx, ny, nz] = n;
  batch.positions.push3(t[0]! ? tx : fx, t[1]! ? ty : fy, t[2]! ? tz : fz);
  batch.positions.push3(t[3]! ? tx : fx, t[4]! ? ty : fy, t[5]! ? tz : fz);
  batch.positions.push3(t[6]! ? tx : fx, t[7]! ? ty : fy, t[8]! ? tz : fz);
  batch.positions.push3(t[9]! ? tx : fx, t[10]! ? ty : fy, t[11]! ? tz : fz);
  for (let i = 0; i < 4; i += 1) batch.normals.push3(nx, ny, nz);
  for (let i = 0; i < 8; i += 2) batch.uvs.push2(uvs[i]!, uvs[i + 1]!);
  for (let i = 0; i < 12; i += 3) batch.colors.push3(colors[i]!, colors[i + 1]!, colors[i + 2]!);
  batch.indices.pushQuadIndices(base, flip);
};

export const pushOrientedQuad = (
  batch: BatchDraft,
  v0: readonly [number, number, number],
  v1: readonly [number, number, number],
  v2: readonly [number, number, number],
  v3: readonly [number, number, number],
  normal: readonly [number, number, number],
  uvs: readonly number[],
  colors: readonly number[],
): void => {
  const base = batch.positions.length / 3;
  batch.positions.push3(v0[0], v0[1], v0[2]);
  batch.positions.push3(v1[0], v1[1], v1[2]);
  batch.positions.push3(v2[0], v2[1], v2[2]);
  batch.positions.push3(v3[0], v3[1], v3[2]);
  for (let i = 0; i < 4; i += 1) batch.normals.push3(normal[0], normal[1], normal[2]);
  for (let i = 0; i < 8; i += 2) batch.uvs.push2(uvs[i]!, uvs[i + 1]!);
  for (let i = 0; i < 12; i += 3) batch.colors.push3(colors[i]!, colors[i + 1]!, colors[i + 2]!);
  batch.indices.pushQuadIndices(base, false);
};

export const buildBottomStairMask = (
  descriptors: readonly BlockDescriptor[],
  parsedStates: readonly CachedBlockState[],
): Uint8Array => {
  const out = new Uint8Array(descriptors.length);
  for (let v = 1; v < out.length; v += 1) {
    if (descriptors[v]!.shape === 'stair' && parsedStates[v]!.parsed.properties.half !== 'top') {
      out[v] = 1;
    }
  }
  return out;
};

export const buildMaskByPredicate = (
  descriptors: readonly BlockDescriptor[],
  pred: (desc: BlockDescriptor) => boolean,
): Uint8Array => {
  const out = new Uint8Array(descriptors.length);
  for (let v = 1; v < out.length; v += 1) {
    if (pred(descriptors[v]!)) out[v] = 1;
  }
  return out;
};

export const emitRuns = (
  u0: number,
  uLimit: number,
  ok: (u: number) => boolean,
  emit: (a: number, b: number) => number,
): number => {
  let count = 0;
  for (let u = u0; u < uLimit;) {
    if (!ok(u)) {
      u += 1;
      continue;
    }
    let u1 = u;
    while (u1 + 1 < uLimit && ok(u1 + 1)) u1 += 1;
    count += emit(u, u1);
    u = u1 + 1;
  }
  return count;
};
