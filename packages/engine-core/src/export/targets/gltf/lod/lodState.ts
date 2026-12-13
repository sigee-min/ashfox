import { POM_BOUNDS_ATTRIBUTE } from '../../../../../../../packages/library/sdk/spec/surface';
import {
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../packages/library/sdk/spec/worldManifest';
import type { TextureAsset } from '../../../../model/texture';
import type { CompiledGltf } from '../build';
import type {
  GltfDocument,
  GltfExtensionName,
  GltfMaterial,
  GltfNode,
  GltfSkin,
} from '../contract';
import { GltfBinaryWriter } from '../mesh/binary';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { optionalLinearVertexColors } from '../../../../textures/vertexColor';
import { computePositionsBounds, type PositionBounds } from '../mesh/vertexLayout';
import type { BakedStaticPropPrimitive } from '../structure/atlasSlice';

export const DEFAULT_STRUCTURE_LOD_DISTANCES: readonly [number, number, number] = [0, 28, 75];
export const DEFAULT_MODEL_LOD_DISTANCES: readonly [number, number, number] = [0, 18, 45];
export const DEFAULT_LOD_HYSTERESIS = 0.15;

const ATTR_KEYS = [
  'POSITION',
  'NORMAL',
  'TANGENT',
  'TEXCOORD_0',
  'TEXCOORD_1',
  'COLOR_0',
  'JOINTS_0',
  'WEIGHTS_0',
  POM_BOUNDS_ATTRIBUTE,
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
] as const;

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
}

export interface QMesh {
  meshIdx: number;
  bounds: PositionBounds;
}

export type LodEmitState = {
  writer: GltfBinaryWriter;
  baseMeshes: number;
  baseNodes: number;
  bvOff: number;
  aOff: number;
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

/** Initialize mutable state for appending LOD meshes, materials, and nodes to a compiled glTF. */
export const initLodState = (c: CompiledGltf, opts: AttachLodOptions): LodEmitState => {
  const d = c.document;
  return {
    writer: new GltfBinaryWriter({ deferVertexCache: opts.deferVertexCache }),
    baseMeshes: d.meshes?.length ?? 0,
    baseNodes: d.nodes.length,
    bvOff: d.bufferViews?.length ?? 0,
    aOff: d.accessors?.length ?? 0,
    nodes: d.nodes.map((n) => ({ ...n })),
    meshes: [...(d.meshes ?? [])],
    images: [...(d.images ?? [])],
    samplers: [...(d.samplers ?? [])],
    textures: [...(d.textures ?? [])],
    materials: [...(d.materials ?? [])],
    skins: [...(d.skins ?? [])],
    usesTextureTransform: false,
    usesGpuInstancing: false,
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

const shiftPrimitiveAccessors = (
  p: NonNullable<GltfDocument['meshes']>[number]['primitives'][number],
  aOff: number,
) => {
  if (p.indices !== undefined) p.indices += aOff;
  for (const k of ATTR_KEYS) if (p.attributes[k] !== undefined) p.attributes[k]! += aOff;
};

const shiftInstancedNodeAccessors = (node: GltfNode, aOff: number) => {
  const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
  if (!attrs) return;
  attrs.TRANSLATION += aOff;
  if (attrs.ROTATION !== undefined) attrs.ROTATION += aOff;
  if (attrs.SCALE !== undefined) attrs.SCALE += aOff;
};

const shiftMeshAccessors = (st: LodEmitState) => {
  if (st.aOff === 0) return;
  for (let i = st.baseMeshes; i < st.meshes.length; i += 1) {
    for (const p of st.meshes[i]!.primitives) shiftPrimitiveAccessors(p, st.aOff);
  }
  for (let i = st.baseNodes; i < st.nodes.length; i += 1) {
    shiftInstancedNodeAccessors(st.nodes[i]!, st.aOff);
  }
};

/** Merge appended LOD buffers, accessors, extensions, and scene roots into a compiled glTF. */
export const finalizeLodGltf = (
  c: CompiledGltf,
  st: LodEmitState,
  rootNodes: number[],
): CompiledGltfWithLod => {
  shiftMeshAccessors(st);
  const [baseLen, tail] = [(c.binary.byteLength + 3) & ~3, st.writer.toUint8Array()];
  const binary = new Uint8Array(baseLen + tail.byteLength);
  binary.set(c.binary, 0);
  binary.set(tail, baseLen);
  const bv = c.document.bufferViews ?? [];
  const used = new Set<GltfExtensionName>(c.document.extensionsUsed ?? []);
  const req = new Set<GltfExtensionName>(c.document.extensionsRequired ?? []);
  if (st.writer.state.usesMeshQuantization)
    [used.add('KHR_mesh_quantization'), req.add('KHR_mesh_quantization')];
  if (st.usesTextureTransform) used.add('KHR_texture_transform');
  if (st.materials.some((m) => m.extensions?.KHR_materials_unlit !== undefined))
    used.add('KHR_materials_unlit');
  if (st.usesGpuInstancing) used.add('EXT_mesh_gpu_instancing');
  const newBv = st.writer.state.bufferViews.map((v) => ({
    ...v,
    byteOffset: (v.byteOffset ?? 0) + baseLen,
  }));
  const newAcc = st.writer.state.accessors.map((a) => ({
    ...a,
    bufferView: a.bufferView + bv.length,
  }));
  const doc: GltfLodDocument = {
    ...c.document,
    extensionsUsed: [...used],
    scenes: [{ ...(c.document.scenes[0] ?? {}), nodes: rootNodes }],
    nodes: st.nodes,
    buffers: [{ ...(c.document.buffers?.[0] ?? {}), byteLength: binary.byteLength }],
    bufferViews: [...bv, ...newBv],
    accessors: [...(c.document.accessors ?? []), ...newAcc],
    meshes: st.meshes,
  };
  if (req.size) doc.extensionsRequired = [...req];
  if (st.images.length)
    Object.assign(doc, { images: st.images, samplers: st.samplers, textures: st.textures });
  if (st.materials.length) doc.materials = st.materials;
  if (st.skins.length) doc.skins = st.skins;
  return { document: doc, binary };
};
