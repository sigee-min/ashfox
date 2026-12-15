import {
  publishReadonly,
  readonlyCache,
  sealCanonicalTextureRaster,
  type CompiledModel,
  type ReadonlyInt32Array,
  type ReadonlyUint8Array,
  type TextureAsset,
} from '@ashfox/engine-core/exports/nonWorld';
import type { WorldProduct } from '@ashfox/engine-core/exports/world';
import { align4, encodeUtf8 } from '@ashfox/internal-contracts';

interface BufferSliceSpec {
  readonly offset: number;
  readonly length: number;
}

export interface WorldSharedLayout {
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

type SerializedGrid = Omit<
  NonNullable<WorldProduct['structures']>[string]['grid'] & object,
  'voxels'
> & {
  readonly voxels: BufferSliceSpec;
};

type StructureRef = NonNullable<WorldProduct['structures']>[string];
type SerializedStructureRef =
  | Extract<StructureRef, { readonly grid?: never }>
  | (Omit<Extract<StructureRef, { readonly grid: object }>, 'grid'> & {
      readonly grid: SerializedGrid;
    });

type TexturePbrMaterial = NonNullable<TextureAsset['pbr']>;
type TexturePbrMapRaster = NonNullable<TexturePbrMaterial['baseColor']>;

type SerializedPbrMap = {
  readonly width: number;
  readonly height: number;
  readonly rgba: BufferSliceSpec;
};

type SerializedPbrMaterial = Omit<
  TexturePbrMaterial,
  'baseColor' | 'metallicRoughness' | 'normal'
> & {
  readonly baseColor?: SerializedPbrMap;
  readonly metallicRoughness?: SerializedPbrMap;
  readonly normal?: SerializedPbrMap;
};

type SerializedTextureAsset = Omit<TextureAsset, 'pbr'> & {
  readonly pbr?: SerializedPbrMaterial;
};

type SerializedCompiledModel = Omit<CompiledModel, 'textures'> & {
  readonly textures: Readonly<Record<string, SerializedTextureAsset>>;
};

type WorldScalarMeta = Omit<WorldProduct, 'heightfield' | 'structures' | 'landUse' | 'models'> & {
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
    | 'roadTiles'
    | 'roadBindings'
    | 'biomeProfiles'
    | 'climateProfiles'
    | 'primaryClimate'
    | 'oceanFloor'
    | 'heightMin'
    | 'heightMax'
  >;
  readonly structures?: Readonly<Record<string, SerializedStructureRef>>;
  readonly models?: readonly (readonly [string, SerializedCompiledModel])[];
};

type WorldTypedSlice = Float32Array | Uint8Array | ReadonlyInt32Array | ReadonlyUint8Array;
type AllocateSlice = (array: WorldTypedSlice) => BufferSliceSpec;

const serializePbrMap = (map: TexturePbrMapRaster, alloc: AllocateSlice): SerializedPbrMap => ({
  width: map.width,
  height: map.height,
  rgba: alloc(map.rgba),
});

const serializeTexture = (tex: TextureAsset, alloc: AllocateSlice): SerializedTextureAsset => {
  if (!tex.pbr) {
    const { pbr: _pbr, ...rest } = tex;
    return rest;
  }
  const { baseColor, metallicRoughness, normal, ...restPbr } = tex.pbr;
  return {
    ...tex,
    pbr: {
      ...restPbr,
      ...(baseColor ? { baseColor: serializePbrMap(baseColor, alloc) } : {}),
      ...(metallicRoughness
        ? { metallicRoughness: serializePbrMap(metallicRoughness, alloc) }
        : {}),
      ...(normal ? { normal: serializePbrMap(normal, alloc) } : {}),
    },
  };
};

const serializeModels = (
  models: WorldProduct['models'],
  alloc: AllocateSlice,
): readonly (readonly [string, SerializedCompiledModel])[] | undefined => {
  if (!models || models.size === 0) return undefined;
  const out: [string, SerializedCompiledModel][] = [];
  for (const [id, model] of models) {
    const textures: Record<string, SerializedTextureAsset> = {};
    for (const [texId, tex] of Object.entries(model.textures)) {
      textures[texId] = serializeTexture(tex, alloc);
    }
    out.push([id, { ...model, textures }]);
  }
  return out.length > 0 ? out : undefined;
};

const restorePbrMap = (
  buffer: SharedArrayBuffer | ArrayBuffer,
  map: SerializedPbrMap,
): TexturePbrMapRaster => ({
  width: map.width,
  height: map.height,
  rgba: publishReadonly(new Uint8Array(buffer, map.rgba.offset, map.rgba.length)),
});

const restorePbrMaterial = (
  buffer: SharedArrayBuffer | ArrayBuffer,
  raw: SerializedPbrMaterial,
): TexturePbrMaterial => {
  const { baseColor, metallicRoughness, normal, ...rest } = raw;
  return {
    ...rest,
    ...(baseColor ? { baseColor: restorePbrMap(buffer, baseColor) } : {}),
    ...(metallicRoughness ? { metallicRoughness: restorePbrMap(buffer, metallicRoughness) } : {}),
    ...(normal ? { normal: restorePbrMap(buffer, normal) } : {}),
  };
};

const restoreTexture = (
  buffer: SharedArrayBuffer | ArrayBuffer,
  tex: SerializedTextureAsset,
): TextureAsset => {
  const { pbr: rawPbr, ...restTex } = tex;
  const raster = restTex.raster ? sealCanonicalTextureRaster(restTex.raster) : undefined;
  const pbr = rawPbr ? restorePbrMaterial(buffer, rawPbr) : undefined;
  return {
    ...restTex,
    ...(raster ? { raster } : {}),
    ...(pbr ? { pbr } : {}),
  };
};

const restoreModels = (
  buffer: SharedArrayBuffer | ArrayBuffer,
  models: readonly (readonly [string, SerializedCompiledModel])[] | undefined,
): WorldProduct['models'] => {
  if (!models || models.length === 0) return undefined;
  const out = new Map<string, CompiledModel>();
  for (const [id, model] of models) {
    const textures: Record<string, TextureAsset> = {};
    for (const [texId, tex] of Object.entries(model.textures)) {
      textures[texId] = restoreTexture(buffer, tex);
    }
    out.set(id, { ...model, textures });
  }
  return out;
};

const serializeStructures = (
  structures: WorldProduct['structures'],
  alloc: AllocateSlice,
): Readonly<Record<string, SerializedStructureRef>> | undefined => {
  if (!structures) return undefined;
  const out: Record<string, SerializedStructureRef> = {};
  for (const [key, ref] of Object.entries(structures)) {
    if (ref.grid) {
      out[key] = {
        ...ref,
        grid: { ...ref.grid, voxels: alloc(ref.grid.voxels) },
      };
    } else {
      const { grid: _unused, ...rest } = ref;
      out[key] = rest;
    }
  }
  return out;
};

const restoreStructures = (
  buffer: SharedArrayBuffer | ArrayBuffer,
  structures: Readonly<Record<string, SerializedStructureRef>> | undefined,
): WorldProduct['structures'] => {
  if (!structures) return undefined;
  const out: Record<string, NonNullable<WorldProduct['structures']>[string]> = {};
  for (const [key, ref] of Object.entries(structures)) {
    if (ref.grid) {
      const { offset, length } = ref.grid.voxels;
      out[key] = {
        ...ref,
        grid: { ...ref.grid, voxels: publishReadonly(new Int32Array(buffer, offset, length)) },
      };
    } else {
      const { grid: _unused, ...rest } = ref;
      out[key] = rest;
    }
  }
  return out;
};

const utf8Decoder = new TextDecoder();
const cachedWorld = readonlyCache(new Map<string, WorldProduct>(), (product) =>
  Object.values(product.structures ?? {}).flatMap((ref) => (ref.grid ? [ref.grid.voxels] : [])),
);

const serializeWorldMeta = (product: WorldProduct, alloc: AllocateSlice): Uint8Array => {
  const hf = product.heightfield;
  const { cells: _cells, ...landUse } = product.landUse;
  const meta: WorldScalarMeta = {
    landUse,
    kind: product.kind,
    growth: product.growth,
    flora: product.flora,
    curbProfile: product.curbProfile,
    stampKits: product.stampKits,
    fixtures: product.fixtures,
    id: product.id,
    source: product.source,
    look: product.look,
    cameraViews: product.cameraViews,
    water: product.water,
    heightfield: {
      size: hf.size,
      chunkSize: hf.chunkSize,
      chunksPerAxis: hf.chunksPerAxis,
      chunkQuads: hf.chunkQuads,
      gridSize: hf.gridSize,
      cellSize: hf.cellSize,
      seaLevel: hf.seaLevel,
      roadTiles: hf.roadTiles,
      roadBindings: hf.roadBindings,
      biomeProfiles: hf.biomeProfiles,
      climateProfiles: hf.climateProfiles,
      primaryClimate: hf.primaryClimate,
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
    boulevards: product.boulevards,
    scatters: product.scatters,
    zones: product.zones,
    worldState: product.worldState,
    surfaces: product.surfaces,
    ambience: product.ambience,
    navGraph: product.navGraph,
    climateOrder: product.climateOrder,
    ...(product.structures ? { structures: serializeStructures(product.structures, alloc) } : {}),
    ...(product.civilBlocks ? { civilBlocks: product.civilBlocks } : {}),
    ...(product.z3Civil ? { z3Civil: product.z3Civil } : {}),
    ...(product.trees ? { trees: product.trees } : {}),
    ...(product.naturalProps ? { naturalProps: product.naturalProps } : {}),
    ...(product.models ? { models: serializeModels(product.models, alloc) } : {}),
  };
  return encodeUtf8(JSON.stringify(meta));
};

const createSliceAllocator = () => {
  const slices: {
    readonly offset: number;
    readonly source: WorldTypedSlice;
  }[] = [];
  let cursor = 0;
  const alloc: AllocateSlice = (source) => {
    const offset = align4(cursor);
    cursor = offset + source.byteLength;
    slices.push({ offset, source });
    return { offset, length: source.length };
  };
  return {
    alloc,
    alignedEnd: () => align4(cursor),
    copyInto: (dst: Uint8Array) => {
      for (const { offset, source } of slices) {
        if (source instanceof Float32Array || source instanceof Uint8Array)
          dst.set(new Uint8Array(source.buffer, source.byteOffset, source.byteLength), offset);
        else if (source.byteLength === source.length) {
          for (let i = 0; i < source.length; i += 1) dst[offset + i] = source[i]!;
        } else new Int32Array(dst.buffer, dst.byteOffset + offset, source.length).set(source);
      }
    },
  };
};

/** Packs the world field and structure slices and scalar metadata in one aligned buffer. */
export const packWorldBuffer = (
  product: WorldProduct,
  useShared: boolean,
): {
  readonly buffer: SharedArrayBuffer | ArrayBuffer;
  readonly layout: WorldSharedLayout;
} => {
  const hf = product.heightfield;
  const { alloc, alignedEnd, copyInto } = createSliceAllocator();
  const metaBytes = serializeWorldMeta(product, alloc);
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
    metaOffset: alignedEnd(),
    metaLength: metaBytes.byteLength,
  };
  const totalBytes = layout.metaOffset + layout.metaLength;
  const buffer = useShared ? new SharedArrayBuffer(totalBytes) : new ArrayBuffer(totalBytes);
  const dst = new Uint8Array(buffer);
  copyInto(dst);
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
  const cached = cachedWorld.get(worldKey);
  if (cached) return cached;
  const metaJson = utf8Decoder.decode(new Uint8Array(buffer, layout.metaOffset, layout.metaLength));
  const meta = JSON.parse(metaJson) as WorldScalarMeta;
  const { structures: rawStructures, models: rawModels, ...restMeta } = meta;
  const structures = restoreStructures(buffer, rawStructures);
  const models = restoreModels(buffer, rawModels);
  const product: WorldProduct = {
    ...restMeta,
    landUse: { ...meta.landUse, cells: viewUint8(buffer, layout.landUse) },
    ...(structures ? { structures } : {}),
    ...(models ? { models } : {}),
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
  cachedWorld.clear();
  cachedWorld.set(worldKey, product);
  return product;
};
