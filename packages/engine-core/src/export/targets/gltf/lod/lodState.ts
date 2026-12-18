import type { TextureAsset } from '../../../../model/texture';
import type { CompiledGltf, GltfDocument, GltfMaterial, GltfNode, GltfSkin } from '../contract';
import { computePositionsBounds, GltfBinaryWriter, type PositionBounds } from '../mesh/binary';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { optionalLinearVertexColors } from '../../../../textures/vertexColor';
import type { BakedStaticPropPrimitive } from '../structure/structureAtlas';

export const DEFAULT_STRUCTURE_LOD_DISTANCES: readonly [number, number, number] = [0, 28, 75];
export const DEFAULT_MODEL_LOD_DISTANCES: readonly [number, number, number] = [0, 18, 45];
export const DEFAULT_LOD_HYSTERESIS = 0.15;

interface AshfoxLodMetadata {
  readonly distances: readonly number[];
  readonly sphere: readonly [number, number, number, number];
  readonly hysteresis: number;
}

export type GltfLodNode = GltfNode;
export type GltfLodDocument = GltfDocument;

export interface CompiledGltfWithLod {
  readonly document: GltfLodDocument;
  readonly binary: Uint8Array;
}

export interface AttachLodOptions {
  readonly distances?: readonly [number, number, number];
  readonly hysteresis?: number;
  readonly customBounds?: ReadonlyMap<string, PositionBounds>;
  readonly bakedLod1Prims?: readonly BakedStaticPropPrimitive[];
  readonly propTextures?: Readonly<Record<string, TextureAsset>>;
  readonly deferVertexCache?: boolean;
  readonly visibleNodeIds?: ReadonlySet<string>;
}

export interface QMesh {
  meshIdx: number;
  bounds: PositionBounds;
}

export type LodEmitState = {
  writer: GltfBinaryWriter;
  nodes: GltfLodNode[];
  meshes: NonNullable<GltfDocument['meshes']>;
  images: NonNullable<GltfDocument['images']>;
  samplers: NonNullable<GltfDocument['samplers']>;
  textures: NonNullable<GltfDocument['textures']>;
  materials: GltfMaterial[];
  skins: GltfSkin[];
  usesTextureTransform: boolean;
  usesGpuInstancing: boolean;
  bakedLod1Prims: readonly BakedStaticPropPrimitive[];
  propTextures: Readonly<Record<string, TextureAsset>>;
};

/** Initialize mutable state backed by a seeded GltfBinaryWriter for appending LODs in place. */
export const initLodState = (c: CompiledGltf, opts: AttachLodOptions): LodEmitState => {
  const d = c.document;
  return {
    writer: GltfBinaryWriter.fromCompiled(c, { deferVertexCache: opts.deferVertexCache }),
    nodes: d.nodes.map((n) => ({ ...n })),
    meshes: [...(d.meshes ?? [])],
    images: [...(d.images ?? [])],
    samplers: [...(d.samplers ?? [])],
    textures: [...(d.textures ?? [])],
    materials: [...(d.materials ?? [])],
    skins: [...(d.skins ?? [])],
    usesTextureTransform: d.extensionsUsed?.includes('KHR_texture_transform') ?? false,
    usesGpuInstancing: d.extensionsUsed?.includes('EXT_mesh_gpu_instancing') ?? false,
    bakedLod1Prims: opts.bakedLod1Prims ?? [],
    propTextures: opts.propTextures ?? {},
  };
};

/** Build canonical Ashfox LOD metadata attached to the root node extras. */
export const buildLodDocumentMetadata = (
  distances: readonly [number, number, number],
  sphere: readonly [number, number, number, number],
  hysteresis = DEFAULT_LOD_HYSTERESIS,
): AshfoxLodMetadata => ({
  distances: [...distances],
  sphere: [...sphere],
  hysteresis,
});

/** Compute quantized translation/scale node properties for a bounded LOD mesh. */
export const lodTransformProps = (_st: LodEmitState, b: PositionBounds) => ({
  translation: [...b.center] as [number, number, number],
  scale: [...b.halfExtent] as [number, number, number],
});

/** Emit an untextured vertex-colored mesh primitive for low-detail LOD proxies. */
export const buildColorLodMesh = (
  st: LodEmitState,
  name: string,
  matName: string,
  p: readonly number[],
  n: readonly number[],
  idx: readonly number[],
  col?: readonly number[],
  lightBake?: readonly number[],
): QMesh | undefined => {
  if (idx.length === 0 || p.length === 0) return undefined;
  let mid = st.materials.findIndex(
    (m) => m.name === matName && !m.pbrMetallicRoughness.baseColorTexture,
  );
  if (mid < 0)
    mid =
      st.materials.push({
        name: matName,
        pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.88 },
      }) - 1;
  const bounds = computePositionsBounds([p]);
  const prim = compileQuantizedGltfPrimitive(
    st.writer,
    p,
    n,
    undefined,
    idx,
    bounds,
    () => mid,
    optionalLinearVertexColors(col, 3),
    undefined,
    undefined,
    undefined,
    undefined,
    lightBake,
  );
  return { meshIdx: st.meshes.push({ name, primitives: [prim] }) - 1, bounds };
};

/** Assemble the LOD-extended glTF document directly from the shared GltfBinaryWriter. */
export const finalizeLodGltf = (
  c: CompiledGltf,
  st: LodEmitState,
  rootNodes: number[],
): CompiledGltfWithLod => {
  const assembled = st.writer.assembleDocument({
    name: c.document.scenes[0]?.name ?? '',
    version: c.document.asset.version,
    generator: c.document.asset.generator,
    copyright: c.document.asset.copyright,
    rootNodes,
    nodes: st.nodes,
    meshes: st.meshes,
    skins: st.skins,
    images: st.images,
    samplers: st.samplers,
    textures: st.textures,
    materials: st.materials,
    animations: c.document.animations,
    usesTextureTransform: st.usesTextureTransform,
    requireTextureTransform: c.document.extensionsRequired?.includes('KHR_texture_transform'),
    usesGpuInstancing: st.usesGpuInstancing,
    extras: c.document.extras,
  });
  if (c.document.scenes[0]?.name === undefined) delete assembled.document.scenes[0]!.name;
  return assembled;
};
