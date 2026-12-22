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
type PbrMapKey = (typeof PBR_MAP_KEYS)[number];
type StructureRef = NonNullable<WorldProduct['structures']>[string];
type SerializedStructureRef =
  | Extract<StructureRef, { readonly grid?: never }>
  | (Omit<Extract<StructureRef, { readonly grid: object }>, 'grid'> & {
      readonly grid: Omit<NonNullable<StructureRef['grid']>, 'voxels'> & {
        readonly voxels: BufferSliceSpec;
      };
    });
type TexturePbrMaterial = NonNullable<TextureAsset['pbr']>;
type SerializedPbrMap = {
  readonly width: number;
  readonly height: number;
  readonly rgba: BufferSliceSpec;
};
type SerializedPbrMaterial = Omit<TexturePbrMaterial, PbrMapKey> &
  Partial<Record<PbrMapKey, SerializedPbrMap>>;
type SerializedTextureAsset = Omit<TextureAsset, 'pbr'> & { readonly pbr?: SerializedPbrMaterial };
type SerializedCompiledModel = Omit<CompiledModel, 'textures'> & {
  readonly textures: Readonly<Record<string, SerializedTextureAsset>>;
};
type WorldTypedSlice = Float32Array | Uint8Array | ReadonlyInt32Array | ReadonlyUint8Array;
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

const heightfieldScalarFields = {
  ...fields(
    number,
    'size',
    'chunkSize',
    'cellSize',
    'seaLevel',
    'oceanFloor',
    'heightMin',
    'heightMax',
  ),
  ...fields(count, 'chunksPerAxis', 'chunkQuads', 'gridSize', 'primaryClimate'),
  roadTiles: optional(object),
  roadBindings: object,
  biomeProfiles: array(object),
  climateProfiles: array(object),
};
type HeightfieldScalarKey = keyof typeof heightfieldScalarFields;
type WorldScalarMeta = Omit<
  WorldProduct,
  'heightfield' | 'structures' | 'landUse' | 'models' | 'floraSprites'
> & {
  readonly landUse: Omit<WorldProduct['landUse'], 'cells'>;
  readonly heightfield: Pick<WorldProduct['heightfield'], HeightfieldScalarKey>;
  readonly structures?: Readonly<Record<string, SerializedStructureRef>>;
  readonly models?: readonly (readonly [string, SerializedCompiledModel])[];
};

const baseStructureRef = record({
  id: text,
  size: tuple(count, count, count),
  ...fields(optional(object), 'distantProxy', 'building', 'grid'),
  ...fields(
    optional(array(object)),
    'facadeTrim',
    'subterraneanVolumes',
    'subterraneanSockets',
    'blockDescriptors',
    'doorThresholds',
    'customPlacements',
    'interiorProps',
  ),
  emissiveAliases: optional(recordOf(literal(true))),
});

const isWorldScalarMeta = (value: unknown, byteLength: number): value is WorldScalarMeta => {
  const slice =
    (stride = 1) =>
    (v: unknown): v is BufferSliceSpec =>
      bufferSlice(v) &&
      v.offset % stride === 0 &&
      v.offset <= byteLength &&
      v.length <= (byteLength - v.offset) / stride;
  const pbrMap = record({ width: count, height: count, rgba: slice() });
  const texture = record({
    ...fields(text, 'id', 'name'),
    ...fields(count, 'width', 'height'),
    source: object,
    visible: boolean,
    sampling: literal('nearest', 'linear'),
    colorSpace: literal('srgb', 'linear'),
    renderMode: literal('default', 'emissive', 'additive', 'layered'),
    renderSides: literal('auto', 'front', 'double'),
    packedAtlas: optional(literal(true)),
    ...fields(optional(array(object)), 'surfaceTiles', 'surfaceRoles'),
    defaultSurfaceRole: optional(text),
    pbr: optional(
      record({
        ...fields(number, 'roughness', 'metallic'),
        ...fields(optional(number), 'normalScale', 'pomDepthM'),
        ...fields(optional(pbrMap), ...PBR_MAP_KEYS),
      }),
    ),
    raster: optional(object),
    metadata: optional(recordOf(union(text, number, boolean))),
  });
  const model = record({
    ...fields(text, 'id', 'name'),
    forward: literal('north', 'south', 'east', 'west'),
    profile: optional(literal('creature', 'prop', 'block')),
    crowd: optional(boolean),
    crowdFps: optional(number),
    textureDensity: literal(16),
    textureResolution: tuple(count, count),
    scene: object,
    textures: recordOf(texture),
    animations: object,
    hitzones: optional(array(object)),
    damageState: optional(object),
  });
  const structureRef = (v: unknown): v is SerializedStructureRef =>
    baseStructureRef(v) &&
    (v.grid === undefined) === (v.emissiveAliases === undefined) &&
    (v.grid === undefined || slice(Int32Array.BYTES_PER_ELEMENT)(v.grid.voxels));
  return record({
    kind: literal('world'),
    id: text,
    source: (v: unknown): v is WorldProduct['source'] =>
      object(v) && v.kind === 'world' && text(v.id),
    landUse: record({ gridSize: count, size: number, cellSize: number }),
    cameraViews: record({ camera: object, previews: array(object) }),
    curbProfile: record({
      height: number,
      cells: recordOf(number),
      sections: recordOf(
        record({
          pieces: array(
            record({
              pts: array(number),
              tile: text,
              curbH: number,
              edge: literal('hard', 'worn', 'curb', 'none'),
              riserMask: optional(count),
            }),
          ),
        }),
      ),
    }),
    flora: record({ cells: array(text), habitats: recordOf(array(object)) }),
    heightfield: record(heightfieldScalarFields),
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
    structures: optional(recordOf(structureRef)),
    civilBlocks: optional(array(object)),
    ...fields(optional(object), 'z3Civil', 'trees', 'naturalProps'),
    models: optional(array(tuple(text, model))),
  })(value);
};

const mapRecord = <In, Out>(rec: Readonly<Record<string, In>>, fn: (v: In) => Out) =>
  Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, fn(v)])) as Record<string, Out>;

const mapPbr = <In, Out>(
  pbr: Omit<TexturePbrMaterial, PbrMapKey> & Partial<Record<PbrMapKey, In>>,
  fn: (map: In) => Out,
): Omit<TexturePbrMaterial, PbrMapKey> & Partial<Record<PbrMapKey, Out>> => {
  const { baseColor: _b, metallicRoughness: _m, normal: _n, ...rest } = pbr;
  const out: Omit<TexturePbrMaterial, PbrMapKey> & Partial<Record<PbrMapKey, Out>> = { ...rest };
  for (const key of PBR_MAP_KEYS) {
    const map = pbr[key];
    if (map) out[key] = fn(map);
  }
  return out;
};

const utf8Decoder = new TextDecoder();
const cachedWorld = readonlyCache(new Map<string, WorldProduct>(), (product) =>
  Object.values(product.structures ?? {}).flatMap((ref) => (ref.grid ? [ref.grid.voxels] : [])),
);

const serializeWorldMeta = (
  product: WorldProduct,
  alloc: (source: WorldTypedSlice) => BufferSliceSpec,
): Uint8Array => {
  const {
    heightfield,
    landUse: { cells: _cells, ...landUse },
    structures,
    models,
    floraSprites: _floraSprites,
    ...rest
  } = product;
  const serializedModels = models?.size
    ? [...models].map(([id, model]): readonly [string, SerializedCompiledModel] => [
        id,
        {
          ...model,
          textures: mapRecord(model.textures, ({ pbr, ...restTex }): SerializedTextureAsset =>
            pbr
              ? {
                  ...restTex,
                  pbr: mapPbr(pbr, (m) => ({
                    width: m.width,
                    height: m.height,
                    rgba: alloc(m.rgba),
                  })),
                }
              : restTex,
          ),
        },
      ])
    : undefined;
  const meta: WorldScalarMeta = {
    ...rest,
    landUse,
    heightfield: Object.fromEntries(
      (Object.keys(heightfieldScalarFields) as HeightfieldScalarKey[]).flatMap((k) =>
        heightfield[k] !== undefined ? [[k, heightfield[k]]] : [],
      ),
    ) as WorldScalarMeta['heightfield'],
    ...(structures
      ? {
          structures: mapRecord(structures, (ref): SerializedStructureRef => {
            if (ref.grid) return { ...ref, grid: { ...ref.grid, voxels: alloc(ref.grid.voxels) } };
            const { grid: _g, ...stripped } = ref;
            return stripped;
          }),
        }
      : {}),
    ...(serializedModels ? { models: serializedModels } : {}),
  };
  return encodeUtf8(JSON.stringify(meta));
};

/** Packs the world field and structure slices and scalar metadata in one aligned buffer. */
export const packWorldBuffer = (
  product: WorldProduct,
  useShared: boolean,
): { readonly buffer: AnyBuffer; readonly layout: WorldSharedLayout } => {
  const slices: { readonly offset: number; readonly source: WorldTypedSlice }[] = [];
  let cursor = 0;
  const alloc = (source: WorldTypedSlice): BufferSliceSpec => {
    const offset = align4(cursor);
    cursor = offset + source.byteLength;
    slices.push({ offset, source });
    return { offset, length: source.length };
  };
  const metaBytes = serializeWorldMeta(product, alloc);
  const hfSlices: Partial<Record<HeightfieldSliceKey | 'landUse', BufferSliceSpec>> = {};
  for (const [key] of HEIGHTFIELD_SLICE_SPECS) hfSlices[key] = alloc(product.heightfield[key]);
  hfSlices.landUse = alloc(product.landUse.cells);
  const layout = {
    ...hfSlices,
    metaOffset: align4(cursor),
    metaLength: metaBytes.byteLength,
  } as WorldSharedLayout;
  const buffer = useShared
    ? new SharedArrayBuffer(layout.metaOffset + layout.metaLength)
    : new ArrayBuffer(layout.metaOffset + layout.metaLength);
  const dst = new Uint8Array(buffer);
  for (const { offset, source } of slices) {
    if (source instanceof Float32Array || source instanceof Uint8Array)
      dst.set(new Uint8Array(source.buffer, source.byteOffset, source.byteLength), offset);
    else if (source.byteLength === source.length) {
      for (let i = 0; i < source.length; i += 1) dst[offset + i] = source[i]!;
    } else new Int32Array(dst.buffer, dst.byteOffset + offset, source.length).set(source);
  }
  dst.set(metaBytes, layout.metaOffset);
  return { buffer, layout };
};

/** Reconstructs a zero-copy `WorldProduct` over a `SharedArrayBuffer` or transferred `ArrayBuffer`. */
export const unpackWorldFromBuffer = (
  worldKey: string,
  buffer: AnyBuffer,
  layout: WorldSharedLayout,
): WorldProduct => {
  const cached = cachedWorld.get(worldKey);
  if (cached) return cached;
  const meta: unknown = JSON.parse(
    utf8Decoder.decode(new Uint8Array(buffer, layout.metaOffset, layout.metaLength)),
  );
  if (!isWorldScalarMeta(meta, buffer.byteLength)) {
    throw new Error('Invalid world buffer metadata');
  }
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
        const { grid: _g, ...stripped } = ref;
        return stripped;
      })
    : undefined;
  const models = rawModels?.length
    ? new Map<string, CompiledModel>(
        rawModels.map(([id, model]) => [
          id,
          {
            ...model,
            textures: mapRecord(model.textures, ({ pbr: rawPbr, ...restTex }): TextureAsset => {
              const raster = restTex.raster
                ? sealCanonicalTextureRaster(restTex.raster)
                : undefined;
              const pbr = rawPbr
                ? mapPbr(rawPbr, (map) => ({
                    width: map.width,
                    height: map.height,
                    rgba: publishReadonly(new Uint8Array(buffer, map.rgba.offset, map.rgba.length)),
                  }))
                : undefined;
              return { ...restTex, ...(raster ? { raster } : {}), ...(pbr ? { pbr } : {}) };
            }),
          },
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
