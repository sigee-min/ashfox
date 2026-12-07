import type { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';
import type { CompiledModel } from '../../../model/compiled';
import type { CubeFaceDirection } from '../../../model/scene';
import type { CardinalFacing } from '../../../project/structure/contract';
import { structureTileTextureId } from './atlas';
import { createMeshBatchBuffers, finalizeMeshBatchBuffers } from './atlasDemote';
import type { BlockDescriptor } from '../tiles/blocks';
import type {
  StructureBakedBatch,
  StructureGrid,
  StructureLightingField,
  StructurePropInstance,
} from '../contract';
import { FACE_BASIS, FACE_CORNER_TABLE } from './lighting';
import type { CachedBlockState } from './faceTexture';

type BakedBatchLayer = StructureBakedBatch['layer'];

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

export const finalizeBatchDraft = (batch: BatchDraft): StructureBakedBatch => ({
  layer: batch.layer,
  textureId: batch.textureId,
  ...finalizeMeshBatchBuffers(batch),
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
  const t = FACE_CORNER_TABLE[dir];
  const n = FACE_BASIS[dir].normal;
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

export interface SliceDims {
  readonly axis: 0 | 1 | 2;
  readonly sliceLen: number;
  readonly uLen: number;
  readonly vLen: number;
}

export const sliceDimsFor = (
  dir: CubeFaceDirection,
  w: number,
  maxY: number,
  d: number,
): SliceDims =>
  dir === 'north' || dir === 'south'
    ? { axis: 2, sliceLen: d, uLen: w, vLen: maxY }
    : dir === 'east' || dir === 'west'
      ? { axis: 0, sliceLen: w, uLen: d, vLen: maxY }
      : { axis: 1, sliceLen: maxY, uLen: w, vLen: d };

export const shiftBakedMeshOriginY = (
  batches: readonly StructureBakedBatch[],
  originY: number,
): readonly StructureBakedBatch[] => {
  if (originY === 0) return batches;
  return batches.map((b) => {
    const pos = Array.from(b.positions);
    for (let i = 1; i < pos.length; i += 3) pos[i] = pos[i]! + originY;
    return { ...b, positions: pos };
  });
};

export const shiftInstanceOriginY = (
  instances: readonly StructurePropInstance[],
  originY: number,
): readonly StructurePropInstance[] =>
  originY === 0
    ? instances
    : instances.map((inst) => ({
        ...inst,
        translation: [
          inst.translation[0],
          inst.translation[1] + originY,
          inst.translation[2],
        ] as const,
      }));

export const collectPropInstances = (
  grid: StructureGrid,
  customModels: Readonly<Record<string, CompiledModel>>,
  maxY: number,
): readonly StructurePropInstance[] => {
  const [w, _h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const rotY = (f: CardinalFacing): 0 | 90 | 180 | 270 =>
    f === 'east' ? 270 : f === 'south' ? 180 : f === 'west' ? 90 : 0;
  return grid.customPlacements
    .filter((cp) => cp.y < maxY && Boolean(customModels[cp.assetAlias]))
    .map((cp) => ({
      assetKey: cp.assetAlias,
      translation: [cp.x - w / 2 + 0.5, cp.y + originY, cp.z - d / 2 + 0.5] as const,
      rotation: rotY(cp.facing),
    }));
};
