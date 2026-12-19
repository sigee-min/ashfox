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
import { bufferSlice, recordOf } from './cacheSchema';
import { cacheShape } from './cacheShape';

interface BufferSliceSpec {
  readonly offset: number;
  readonly length: number;
}

const HEIGHTFIELD_SLICE_SPECS = [
  ['heights', 'f32'],
  ['normals', 'f32'],
  ['temperature', 'f32'],
  ['moisture', 'f32'],
  ['climates', 'u8'],
  ['biomes', 'u8'],
  ['splatmap', 'u8'],
  ['roadMask', 'f32'],
  ['roadSurface', 'u8'],
  ['riverMask', 'f32'],
  ['waterLevel', 'f32'],
  ['cavePortalMask', 'u8'],
  ['skylight', 'f32'],
] as const;

type HeightfieldSliceKey = (typeof HEIGHTFIELD_SLICE_SPECS)[number][0];

export type WorldSharedLayout = {
  readonly [K in HeightfieldSliceKey | 'landUse']: BufferSliceSpec;
} & {
  readonly metaOffset: number;
  readonly metaLength: number;
};

const PBR_MAP_KEYS = ['baseColor', 'metallicRoughness', 'normal'] as const;
const HEIGHTFIELD_NUMBER_KEYS = [
  'size',
  'chunkSize',
  'cellSize',
  'seaLevel',
  'oceanFloor',
  'heightMin',
  'heightMax',
] as const;
const HEIGHTFIELD_COUNT_KEYS = [
  'chunksPerAxis',
  'chunkQuads',
  'gridSize',
  'primaryClimate',
] as const;
const HEIGHTFIELD_SCALAR_KEYS = [
  ...HEIGHTFIELD_NUMBER_KEYS,
  ...HEIGHTFIELD_COUNT_KEYS,
  'roadTiles',
  'roadBindings',
  'biomeProfiles',
  'climateProfiles',
] as const;

type StructureRef = NonNullable<WorldProduct['structures']>[string];
type SerializedGrid = Omit<NonNullable<StructureRef['grid']>, 'voxels'> & {
  readonly voxels: BufferSliceSpec;
};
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
type SerializedPbrMaterial = Omit<TexturePbrMaterial, (typeof PBR_MAP_KEYS)[number]> &
  Partial<Record<(typeof PBR_MAP_KEYS)[number], SerializedPbrMap>>;
type SerializedTextureAsset = Omit<TextureAsset, 'pbr'> & {
  readonly pbr?: SerializedPbrMaterial;
};
type SerializedCompiledModel = Omit<CompiledModel, 'textures'> & {
  readonly textures: Readonly<Record<string, SerializedTextureAsset>>;
};
type WorldScalarMeta = Omit<
  WorldProduct,
  'heightfield' | 'structures' | 'landUse' | 'models' | 'floraSprites'
> & {
  readonly landUse: Omit<WorldProduct['landUse'], 'cells'>;
  readonly heightfield: Pick<WorldProduct['heightfield'], (typeof HEIGHTFIELD_SCALAR_KEYS)[number]>;
  readonly structures?: Readonly<Record<string, SerializedStructureRef>>;
  readonly models?: readonly (readonly [string, SerializedCompiledModel])[];
};

type WorldTypedSlice = Float32Array | Uint8Array | ReadonlyInt32Array | ReadonlyUint8Array;
type AllocateSlice = (array: WorldTypedSlice) => BufferSliceSpec;
type AnyBuffer = SharedArrayBuffer | ArrayBuffer;

const {
  text,
  number,
  count,
  boolean,
  object,
  fields,
  record,
  array,
  literal,
  optional,
  union,
  tuple,
} = cacheShape;

const serializedPbrMap = record({ width: count, height: count, rgba: bufferSlice });
const serializedPbrMaterial = record({
  roughness: number,
  metallic: number,
  normalScale: optional(number),
  pomDepthM: optional(number),
  ...fields(optional(serializedPbrMap), ...PBR_MAP_KEYS),
});
const serializedTexture = record({
  id: text,
  name: text,
  width: count,
  height: count,
  source: object,
  visible: boolean,
  sampling: literal('nearest', 'linear'),
  colorSpace: literal('srgb', 'linear'),
  renderMode: literal('default', 'emissive', 'additive', 'layered'),
  renderSides: literal('auto', 'front', 'double'),
  packedAtlas: optional(literal(true)),
  surfaceTiles: optional(array(object)),
  surfaceRoles: optional(array(object)),
  defaultSurfaceRole: optional(text),
  pbr: optional(serializedPbrMaterial),
  raster: optional(object),
  metadata: optional(recordOf(union(text, number, boolean))),
});
const serializedCompiledModel = record({
  id: text,
  name: text,
  forward: literal('north', 'south', 'east', 'west'),
  profile: optional(literal('creature', 'prop', 'block')),
  crowd: optional(boolean),
  crowdFps: optional(number),
  textureDensity: literal(16),
  textureResolution: tuple(count, count),
  scene: object,
  textures: recordOf(serializedTexture),
  animations: object,
  hitzones: optional(array(object)),
  damageState: optional(object),
});
const serializedStructureRef = record({
  id: text,
  size: tuple(count, count, count),
  distantProxy: optional(object),
  facadeTrim: optional(array(object)),
  building: optional(object),
  subterraneanVolumes: optional(array(object)),
  subterraneanSockets: optional(array(object)),
  blockDescriptors: optional(array(object)),
  doorThresholds: optional(array(object)),
  customPlacements: optional(array(object)),
  interiorProps: optional(array(object)),
  grid: optional(object),
  emissiveAliases: optional(recordOf(literal(true))),
});
const worldScalarMetaShape = record({
  kind: literal('world'),
  id: text,
  source: object,
  landUse: record({ gridSize: count, size: number, cellSize: number }),
  cameraViews: record({ camera: object, previews: array(object) }),
  curbProfile: record({ height: number, cells: recordOf(number) }),
  flora: record({ cells: array(text), habitats: recordOf(array(object)) }),
  heightfield: record({
    ...fields(number, ...HEIGHTFIELD_NUMBER_KEYS),
    ...fields(count, ...HEIGHTFIELD_COUNT_KEYS),
    roadTiles: optional(object),
    roadBindings: object,
    biomeProfiles: array(object),
    climateProfiles: array(object),
  }),
  ...fields(
    object,
    'growth',
    'stampKits',
    'fixtures',
    'look',
    'worldState',
    'ambience',
    'navGraph',
  ),
  ...fields(
    array(object),
    'water',
    'lakes',
    'rivers',
    'waterfalls',
    'crossings',
    'bridges',
    'caves',
    'pois',
    'landmarks',
    'settlements',
    'roads',
    'boulevards',
    'scatters',
    'zones',
    'surfaces',
  ),
  climateOrder: array(text),
  structures: optional(recordOf(serializedStructureRef)),
  civilBlocks: optional(array(object)),
  z3Civil: optional(object),
  trees: optional(object),
  naturalProps: optional(object),
  models: optional(array(tuple(text, serializedCompiledModel))),
});

const fitsBuffer = (spec: BufferSliceSpec, byteLength: number, stride = 1): boolean =>
  spec.offset % stride === 0 &&
  spec.offset <= byteLength &&
  spec.length <= (byteLength - spec.offset) / stride;

const isWorldScalarMeta = (value: unknown, byteLength: number): value is WorldScalarMeta =>
  worldScalarMetaShape(value) &&
  value.source.kind === 'world' &&
  text(value.source.id) &&
  (value.structures === undefined ||
    Object.values(value.structures).every((ref) =>
      ref.grid === undefined
        ? ref.emissiveAliases === undefined
        : ref.emissiveAliases !== undefined &&
          bufferSlice(ref.grid.voxels) &&
          fitsBuffer(ref.grid.voxels, byteLength, Int32Array.BYTES_PER_ELEMENT),
    )) &&
  (value.models === undefined ||
    value.models.every(([, model]) =>
      Object.values(model.textures).every((tex) =>
        PBR_MAP_KEYS.every((key) => {
          const map = tex.pbr?.[key];
          return map === undefined || fitsBuffer(map.rgba, byteLength);
        }),
      ),
    ));

const mapPbrMaps = <In extends { readonly width: number; readonly height: number }, Out>(
  pbr: { readonly [K in (typeof PBR_MAP_KEYS)[number]]?: In },
  transform: (map: In) => Out,
): Partial<Record<(typeof PBR_MAP_KEYS)[number], Out>> => {
  const out: Partial<Record<(typeof PBR_MAP_KEYS)[number], Out>> = {};
  for (const key of PBR_MAP_KEYS) {
    const map = pbr[key];
    if (map) out[key] = transform(map);
  }
  return out;
};

const mapRecord = <In, Out>(
  entries: Readonly<Record<string, In>>,
  transform: (value: In) => Out,
): Record<string, Out> => {
  const out: Record<string, Out> = {};
  for (const [key, value] of Object.entries(entries)) out[key] = transform(value);
  return out;
};

const serializeTexture = (tex: TextureAsset, alloc: AllocateSlice): SerializedTextureAsset => {
  if (!tex.pbr) {
    const { pbr: _pbr, ...rest } = tex;
    return rest;
  }
  const { baseColor: _b, metallicRoughness: _m, normal: _n, ...restPbr } = tex.pbr;
  return {
    ...tex,
    pbr: {
      ...restPbr,
      ...mapPbrMaps(tex.pbr, (map): SerializedPbrMap => ({
        width: map.width,
        height: map.height,
        rgba: alloc(map.rgba),
      })),
    },
  };
};

const restorePbrMaterial = (buffer: AnyBuffer, raw: SerializedPbrMaterial): TexturePbrMaterial => {
  const { baseColor: _b, metallicRoughness: _m, normal: _n, ...rest } = raw;
  return {
    ...rest,
    ...mapPbrMaps(raw, (map): TexturePbrMapRaster => ({
      width: map.width,
      height: map.height,
      rgba: publishReadonly(new Uint8Array(buffer, map.rgba.offset, map.rgba.length)),
    })),
  };
};

const restoreTexture = (buffer: AnyBuffer, tex: SerializedTextureAsset): TextureAsset => {
  const { pbr: rawPbr, ...restTex } = tex;
  const raster = restTex.raster ? sealCanonicalTextureRaster(restTex.raster) : undefined;
  const pbr = rawPbr ? restorePbrMaterial(buffer, rawPbr) : undefined;
  return { ...restTex, ...(raster ? { raster } : {}), ...(pbr ? { pbr } : {}) };
};

const utf8Decoder = new TextDecoder();
const cachedWorld = readonlyCache(new Map<string, WorldProduct>(), (product) =>
  Object.values(product.structures ?? {}).flatMap((ref) => (ref.grid ? [ref.grid.voxels] : [])),
);

const pickHeightfieldScalars = (
  hf: WorldProduct['heightfield'],
): WorldScalarMeta['heightfield'] => {
  const out: Partial<Record<(typeof HEIGHTFIELD_SCALAR_KEYS)[number], unknown>> = {};
  for (const key of HEIGHTFIELD_SCALAR_KEYS) {
    if (hf[key] !== undefined) out[key] = hf[key];
  }
  return out as WorldScalarMeta['heightfield'];
};

const serializeWorldMeta = (product: WorldProduct, alloc: AllocateSlice): Uint8Array => {
  const {
    heightfield,
    landUse: { cells: _cells, ...landUse },
    structures,
    models,
    floraSprites: _floraSprites,
    ...rest
  } = product;
  const serializedModels: readonly (readonly [string, SerializedCompiledModel])[] | undefined =
    models && models.size > 0
      ? [...models].map(([id, model]) => [
          id,
          { ...model, textures: mapRecord(model.textures, (tex) => serializeTexture(tex, alloc)) },
        ])
      : undefined;
  const meta: WorldScalarMeta = {
    ...rest,
    landUse,
    heightfield: pickHeightfieldScalars(heightfield),
    ...(structures
      ? {
          structures: mapRecord(structures, (ref): SerializedStructureRef => {
            if (ref.grid) return { ...ref, grid: { ...ref.grid, voxels: alloc(ref.grid.voxels) } };
            const { grid: _unused, ...stripped } = ref;
            return stripped;
          }),
        }
      : {}),
    ...(serializedModels ? { models: serializedModels } : {}),
  };
  return encodeUtf8(JSON.stringify(meta));
};

const createSliceAllocator = () => {
  const slices: { readonly offset: number; readonly source: WorldTypedSlice }[] = [];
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
): { readonly buffer: AnyBuffer; readonly layout: WorldSharedLayout } => {
  const hf = product.heightfield;
  const { alloc, alignedEnd, copyInto } = createSliceAllocator();
  const metaBytes = serializeWorldMeta(product, alloc);
  const slices: Partial<Record<HeightfieldSliceKey | 'landUse', BufferSliceSpec>> = {};
  for (const [key] of HEIGHTFIELD_SLICE_SPECS) slices[key] = alloc(hf[key]);
  slices.landUse = alloc(product.landUse.cells);
  const layout = {
    ...slices,
    metaOffset: alignedEnd(),
    metaLength: metaBytes.byteLength,
  } as WorldSharedLayout;
  const buffer = useShared
    ? new SharedArrayBuffer(layout.metaOffset + layout.metaLength)
    : new ArrayBuffer(layout.metaOffset + layout.metaLength);
  const dst = new Uint8Array(buffer);
  copyInto(dst);
  dst.set(metaBytes, layout.metaOffset);
  return { buffer, layout };
};

const decodeWorldScalarMeta = (buffer: AnyBuffer, layout: WorldSharedLayout): WorldScalarMeta => {
  const metaJson = utf8Decoder.decode(new Uint8Array(buffer, layout.metaOffset, layout.metaLength));
  const parsed: unknown = JSON.parse(metaJson);
  if (!isWorldScalarMeta(parsed, buffer.byteLength)) {
    throw new Error('Invalid world buffer metadata');
  }
  return parsed;
};

/** Reconstructs a zero-copy `WorldProduct` over a `SharedArrayBuffer` or transferred `ArrayBuffer`. */
export const unpackWorldFromBuffer = (
  worldKey: string,
  buffer: AnyBuffer,
  layout: WorldSharedLayout,
): WorldProduct => {
  const cached = cachedWorld.get(worldKey);
  if (cached) return cached;
  const meta = decodeWorldScalarMeta(buffer, layout);
  const { structures: rawStructures, models: rawModels, ...restMeta } = meta;
  const structures = rawStructures
    ? mapRecord(rawStructures, (ref): StructureRef => {
        if (ref.grid) {
          const { offset, length } = ref.grid.voxels;
          return {
            ...ref,
            grid: { ...ref.grid, voxels: publishReadonly(new Int32Array(buffer, offset, length)) },
          };
        }
        const { grid: _unused, ...stripped } = ref;
        return stripped;
      })
    : undefined;
  const models =
    rawModels && rawModels.length > 0
      ? new Map<string, CompiledModel>(
          rawModels.map(([id, model]) => [
            id,
            { ...model, textures: mapRecord(model.textures, (tex) => restoreTexture(buffer, tex)) },
          ]),
        )
      : undefined;
  const hfViews: Record<string, Float32Array | Uint8Array> = {};
  for (const [key, kind] of HEIGHTFIELD_SLICE_SPECS) {
    const spec = layout[key];
    hfViews[key] =
      kind === 'f32'
        ? new Float32Array(buffer, spec.offset, spec.length)
        : new Uint8Array(buffer, spec.offset, spec.length);
  }
  const product: WorldProduct = {
    ...restMeta,
    landUse: {
      ...meta.landUse,
      cells: new Uint8Array(buffer, layout.landUse.offset, layout.landUse.length),
    },
    ...(structures ? { structures } : {}),
    ...(models ? { models } : {}),
    heightfield: {
      ...meta.heightfield,
      ...(hfViews as Pick<WorldProduct['heightfield'], HeightfieldSliceKey>),
    },
  };
  cachedWorld.clear();
  cachedWorld.set(worldKey, product);
  return product;
};
