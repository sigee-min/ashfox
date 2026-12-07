import {
  buildWorldChunkArtifact,
  type AshfoxSettingsOverride,
  type WorldChunkArtifact,
  type WorldProduct,
} from '@ashfox/engine-core';
import { align4, encodeUtf8 } from '@ashfox/internal-contracts';

interface BufferSliceSpec {
  readonly offset: number;
  readonly length: number;
}

interface WorldSharedLayout {
  readonly heights: BufferSliceSpec;
  readonly normals: BufferSliceSpec;
  readonly temperature: BufferSliceSpec;
  readonly moisture: BufferSliceSpec;
  readonly climates: BufferSliceSpec;
  readonly biomes: BufferSliceSpec;
  readonly splatmap: BufferSliceSpec;
  readonly roadMask: BufferSliceSpec;
  readonly roadSurface: BufferSliceSpec;
  readonly riverMask: BufferSliceSpec;
  readonly waterLevel: BufferSliceSpec;
  readonly cavePortalMask: BufferSliceSpec;
  readonly skylight: BufferSliceSpec;
  readonly landUse: BufferSliceSpec;
  readonly metaOffset: number;
  readonly metaLength: number;
}

export interface BuildWorldChunkInput {
  readonly kind: 'build-world-chunk';
  readonly worldKey: string;
  readonly buffer: SharedArrayBuffer | ArrayBuffer;
  readonly layout: WorldSharedLayout;
  readonly coordinates: readonly (readonly [cx: number, cz: number])[];
  readonly settings?: AshfoxSettingsOverride;
}

export interface BuildWorldChunkOutput {
  readonly kind: 'build-world-chunk';
  readonly chunks: readonly WorldChunkArtifact[];
}

type SerializedGrid = Omit<
  NonNullable<WorldProduct['structures']>[string]['grid'] & object,
  'voxels'
> & {
  readonly voxels: readonly number[];
};

type SerializedStructureRef = Omit<NonNullable<WorldProduct['structures']>[string], 'grid'> & {
  readonly grid?: SerializedGrid;
};

type WorldScalarMeta = Omit<WorldProduct, 'heightfield' | 'structures' | 'landUse'> & {
  readonly landUse: Omit<WorldProduct['landUse'], 'cells'>;
  readonly heightfield: Pick<
    WorldProduct['heightfield'],
    | 'size'
    | 'chunkSize'
    | 'chunksPerAxis'
    | 'chunkQuads'
    | 'gridSize'
    | 'cellSize'
    | 'seaLevel'
    | 'oceanFloor'
    | 'heightMin'
    | 'heightMax'
  >;
  readonly structures?: Readonly<Record<string, SerializedStructureRef>>;
};

const serializeStructures = (
  structures: WorldProduct['structures'],
): Readonly<Record<string, SerializedStructureRef>> | undefined => {
  if (!structures) return undefined;
  const out: Record<string, SerializedStructureRef> = {};
  for (const [key, ref] of Object.entries(structures)) {
    if (ref.grid) {
      out[key] = { ...ref, grid: { ...ref.grid, voxels: Array.from(ref.grid.voxels) } };
    } else {
      const { grid: _unused, ...rest } = ref;
      out[key] = rest;
    }
  }
  return out;
};

const restoreStructures = (
  structures: Readonly<Record<string, SerializedStructureRef>> | undefined,
): WorldProduct['structures'] => {
  if (!structures) return undefined;
  const out: Record<string, NonNullable<WorldProduct['structures']>[string]> = {};
  for (const [key, ref] of Object.entries(structures)) {
    if (ref.grid) {
      out[key] = { ...ref, grid: { ...ref.grid, voxels: new Int32Array(ref.grid.voxels) } };
    } else {
      const { grid: _unused, ...rest } = ref;
      out[key] = rest;
    }
  }
  return out;
};

const utf8Decoder = new TextDecoder();
let cachedWorldKey = '';
let cachedWorldProduct: WorldProduct | null = null;

const serializeWorldMeta = (product: WorldProduct): Uint8Array => {
  const hf = product.heightfield;
  const { cells: _cells, ...landUse } = product.landUse;
  const meta: WorldScalarMeta = {
    landUse,
    kind: product.kind,
    id: product.id,
    source: product.source,
    heightfield: {
      size: hf.size,
      chunkSize: hf.chunkSize,
      chunksPerAxis: hf.chunksPerAxis,
      chunkQuads: hf.chunkQuads,
      gridSize: hf.gridSize,
      cellSize: hf.cellSize,
      seaLevel: hf.seaLevel,
      oceanFloor: hf.oceanFloor,
      heightMin: hf.heightMin,
      heightMax: hf.heightMax,
    },
    lakes: product.lakes,
    rivers: product.rivers,
    waterfalls: product.waterfalls,
    crossings: product.crossings,
    bridges: product.bridges,
    caves: product.caves,
    pois: product.pois,
    landmarks: product.landmarks,
    settlements: product.settlements,
    roads: product.roads,
    scatters: product.scatters,
    zones: product.zones,
    worldState: product.worldState,
    navGraph: product.navGraph,
    climateOrder: product.climateOrder,
    ...(product.structures ? { structures: serializeStructures(product.structures) } : {}),
    ...(product.civilBlocks ? { civilBlocks: product.civilBlocks } : {}),
    ...(product.z3Civil ? { z3Civil: product.z3Civil } : {}),
  };
  return encodeUtf8(JSON.stringify(meta));
};

const copyTypedSlice = (dst: Uint8Array, offset: number, src: Float32Array | Uint8Array): void => {
  dst.set(new Uint8Array(src.buffer, src.byteOffset, src.byteLength), offset);
};

/** Packs all read-only world heightfield buffers and metadata into one 4-byte-aligned shared or transferable buffer. */
export const packWorldBuffer = (
  product: WorldProduct,
  useShared: boolean,
): {
  readonly buffer: SharedArrayBuffer | ArrayBuffer;
  readonly layout: WorldSharedLayout;
} => {
  const hf = product.heightfield;
  const metaBytes = serializeWorldMeta(product);
  let cursor = 0;
  const alloc = (arr: Float32Array | Uint8Array): BufferSliceSpec => {
    const offset = align4(cursor);
    cursor = offset + arr.byteLength;
    return { offset, length: arr.length };
  };
  const layout: WorldSharedLayout = {
    heights: alloc(hf.heights),
    normals: alloc(hf.normals),
    temperature: alloc(hf.temperature),
    moisture: alloc(hf.moisture),
    climates: alloc(hf.climates),
    biomes: alloc(hf.biomes),
    splatmap: alloc(hf.splatmap),
    roadMask: alloc(hf.roadMask),
    roadSurface: alloc(hf.roadSurface),
    riverMask: alloc(hf.riverMask),
    waterLevel: alloc(hf.waterLevel),
    cavePortalMask: alloc(hf.cavePortalMask),
    skylight: alloc(hf.skylight),
    landUse: alloc(product.landUse.cells),
    metaOffset: align4(cursor),
    metaLength: metaBytes.byteLength,
  };
  const totalBytes = layout.metaOffset + layout.metaLength;
  const buffer = useShared ? new SharedArrayBuffer(totalBytes) : new ArrayBuffer(totalBytes);
  const dst = new Uint8Array(buffer);
  copyTypedSlice(dst, layout.heights.offset, hf.heights);
  copyTypedSlice(dst, layout.normals.offset, hf.normals);
  copyTypedSlice(dst, layout.temperature.offset, hf.temperature);
  copyTypedSlice(dst, layout.moisture.offset, hf.moisture);
  copyTypedSlice(dst, layout.climates.offset, hf.climates);
  copyTypedSlice(dst, layout.biomes.offset, hf.biomes);
  copyTypedSlice(dst, layout.splatmap.offset, hf.splatmap);
  copyTypedSlice(dst, layout.roadMask.offset, hf.roadMask);
  copyTypedSlice(dst, layout.roadSurface.offset, hf.roadSurface);
  copyTypedSlice(dst, layout.riverMask.offset, hf.riverMask);
  copyTypedSlice(dst, layout.waterLevel.offset, hf.waterLevel);
  copyTypedSlice(dst, layout.cavePortalMask.offset, hf.cavePortalMask);
  copyTypedSlice(dst, layout.skylight.offset, hf.skylight);
  copyTypedSlice(dst, layout.landUse.offset, product.landUse.cells);
  dst.set(metaBytes, layout.metaOffset);
  return { buffer, layout };
};

const viewFloat32 = (
  buffer: SharedArrayBuffer | ArrayBuffer,
  spec: BufferSliceSpec,
): Float32Array => new Float32Array(buffer, spec.offset, spec.length);

const viewUint8 = (buffer: SharedArrayBuffer | ArrayBuffer, spec: BufferSliceSpec): Uint8Array =>
  new Uint8Array(buffer, spec.offset, spec.length);

/** Reconstructs a zero-copy `WorldProduct` over a `SharedArrayBuffer` or transferred `ArrayBuffer`. */
export const unpackWorldFromBuffer = (
  worldKey: string,
  buffer: SharedArrayBuffer | ArrayBuffer,
  layout: WorldSharedLayout,
): WorldProduct => {
  if (cachedWorldProduct && cachedWorldKey === worldKey) return cachedWorldProduct;
  const metaJson = utf8Decoder.decode(new Uint8Array(buffer, layout.metaOffset, layout.metaLength));
  const meta = JSON.parse(metaJson) as WorldScalarMeta;
  const { structures: rawStructures, ...restMeta } = meta;
  const structures = restoreStructures(rawStructures);
  const product: WorldProduct = {
    ...restMeta,
    landUse: { ...meta.landUse, cells: viewUint8(buffer, layout.landUse) },
    ...(structures ? { structures } : {}),
    heightfield: {
      ...meta.heightfield,
      heights: viewFloat32(buffer, layout.heights),
      normals: viewFloat32(buffer, layout.normals),
      temperature: viewFloat32(buffer, layout.temperature),
      moisture: viewFloat32(buffer, layout.moisture),
      climates: viewUint8(buffer, layout.climates),
      biomes: viewUint8(buffer, layout.biomes),
      splatmap: viewUint8(buffer, layout.splatmap),
      roadMask: viewFloat32(buffer, layout.roadMask),
      roadSurface: viewUint8(buffer, layout.roadSurface),
      riverMask: viewFloat32(buffer, layout.riverMask),
      waterLevel: viewFloat32(buffer, layout.waterLevel),
      cavePortalMask: viewUint8(buffer, layout.cavePortalMask),
      skylight: viewFloat32(buffer, layout.skylight),
    },
  };
  cachedWorldKey = worldKey;
  cachedWorldProduct = product;
  return product;
};

/** Compiles the assigned chunks against one zero-copy world view. */
export const runBuildWorldChunkTask = (task: BuildWorldChunkInput): BuildWorldChunkOutput => {
  const product = unpackWorldFromBuffer(task.worldKey, task.buffer, task.layout);
  return {
    kind: 'build-world-chunk',
    chunks: task.coordinates.map(([cx, cz]) =>
      buildWorldChunkArtifact(product, cx, cz, undefined, task.settings),
    ),
  };
};
