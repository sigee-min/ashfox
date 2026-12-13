import type { CompiledGltf } from '../build';
import type {
  GltfAccessor,
  GltfDocument,
  GltfExtensionName,
  GltfMaterial,
  GltfMesh,
  GltfNode,
  GltfPrimitive,
} from '../contract';
import { GltfBinaryWriter } from './binary';
import { addWorldByteAttribute, vertexColorAttribute } from './primitive';
import {
  WORLD_LIGHT_ST_ATTRIBUTE,
  WORLD_SKY_EDGE_ATTRIBUTE,
} from '../../../../../../../packages/library/sdk/spec/worldManifest';
import {
  compactBufferViews,
  computeCanonicalWaterBounds,
  readAccessorValues,
  readWorldBytes,
  transformNodeForBounds,
} from './quantizeTransform';
import { computeOrthogonalTangents } from './tangent';
import { optimizeVertexCache, remapVertexAttribute } from './vertexCache';
import {
  computePositionsBounds,
  encodeQuantizedUvs,
  normalizePositionsWithBounds,
  type PositionBounds,
  type UvTransform,
} from './vertexLayout';

const primitiveNeedsQuantization = (
  prim: GltfPrimitive,
  accessors: readonly GltfAccessor[],
): boolean => {
  const attrs = [
    prim.attributes.POSITION,
    prim.attributes.NORMAL,
    prim.attributes.TANGENT,
    prim.attributes.TEXCOORD_0,
  ];
  return attrs.some((idx) => idx !== undefined && accessors[idx]?.componentType === 5126);
};

const withUvTransformOnInfo = <T extends { extensions?: { KHR_texture_transform?: object } }>(
  info: T | undefined,
  tr: UvTransform,
): T | undefined => {
  if (!info) return undefined;
  const existing = (info as { texCoord?: number }).texCoord;
  if (existing !== undefined && existing !== 0) return info;
  const prev = info.extensions?.KHR_texture_transform as
    { offset?: [number, number]; scale?: [number, number] } | undefined;
  const nextOffset: [number, number] = prev?.offset
    ? [
        prev.offset[0] + tr.offset[0] * (prev.scale?.[0] ?? 1),
        prev.offset[1] + tr.offset[1] * (prev.scale?.[1] ?? 1),
      ]
    : [tr.offset[0], tr.offset[1]];
  const nextScale: [number, number] = prev?.scale
    ? [prev.scale[0] * tr.scale[0], prev.scale[1] * tr.scale[1]]
    : [tr.scale[0], tr.scale[1]];
  return {
    ...info,
    extensions: {
      ...info.extensions,
      KHR_texture_transform: { offset: nextOffset, scale: nextScale },
    },
  };
};

/** Clones a material with a composed `KHR_texture_transform` on `TEXCOORD_0` maps. */
const applyUvTransformMaterial = (
  materials: GltfMaterial[],
  matIdx: number | undefined,
  tr: UvTransform | undefined,
  cache: Map<string, number>,
): number | undefined => {
  if (matIdx === undefined || !tr) return matIdx;
  const key = `${matIdx}:${tr.offset[0]},${tr.offset[1]},${tr.scale[0]},${tr.scale[1]}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const base = materials[matIdx];
  if (!base) return matIdx;
  const cloned: GltfMaterial = {
    ...base,
    pbrMetallicRoughness: {
      ...base.pbrMetallicRoughness,
      ...(base.pbrMetallicRoughness.baseColorTexture
        ? {
            baseColorTexture: withUvTransformOnInfo(base.pbrMetallicRoughness.baseColorTexture, tr),
          }
        : {}),
      ...(base.pbrMetallicRoughness.metallicRoughnessTexture
        ? {
            metallicRoughnessTexture: withUvTransformOnInfo(
              base.pbrMetallicRoughness.metallicRoughnessTexture,
              tr,
            ),
          }
        : {}),
    },
    ...(base.normalTexture ? { normalTexture: withUvTransformOnInfo(base.normalTexture, tr) } : {}),
    ...(base.occlusionTexture
      ? { occlusionTexture: withUvTransformOnInfo(base.occlusionTexture, tr) }
      : {}),
    ...(base.emissiveTexture
      ? { emissiveTexture: withUvTransformOnInfo(base.emissiveTexture, tr) }
      : {}),
  };
  const nextIdx = materials.push(cloned) - 1;
  cache.set(key, nextIdx);
  return nextIdx;
};

interface MutableQuantizeState {
  readonly doc: GltfDocument;
  readonly binary: Uint8Array;
  readonly writer: GltfBinaryWriter;
  readonly materials: GltfMaterial[];
  readonly matCache: Map<string, number>;
  usesTextureTransform: boolean;
}

const remapOpt = (
  vals: number[] | undefined,
  vertexCount: number,
  remap: Uint32Array | null,
): number[] | undefined =>
  vals === undefined || remap === null
    ? vals
    : remapVertexAttribute(vals, vals.length / vertexCount, remap);

interface RawPrimitiveStreams {
  readonly rawPos: number[];
  readonly rawNorm: number[];
  readonly rawUvs: number[] | undefined;
  readonly rawUv1: number[] | undefined;
  readonly rawMotion: number[] | undefined;
  readonly rawDepth: number[] | undefined;
  readonly rawCascade: number[] | undefined;
  readonly rawSkyEdge: Uint8Array | undefined;
  readonly rawLightSt: Uint8Array | undefined;
  readonly rawColor: number[] | undefined;
  readonly rawIndices: number[];
  readonly rawTan: number[] | undefined;
}

const readRawPrimitiveStreams = (
  doc: GltfDocument,
  binary: Uint8Array,
  prim: GltfPrimitive,
): RawPrimitiveStreams => {
  const read = (index: number | undefined): number[] | undefined =>
    index === undefined ? undefined : readAccessorValues(doc, binary, index);
  const rawPos = read(prim.attributes.POSITION)!;
  const rawNorm =
    read(prim.attributes.NORMAL) ??
    new Array<number>(rawPos.length).fill(0).map((_, i) => (i % 3 === 1 ? 1 : 0));
  const rawUvs = read(prim.attributes.TEXCOORD_0);
  const rawUv1 = read(prim.attributes.TEXCOORD_1);
  const rawDepth = read(prim.attributes._WATER_DEPTH);
  const rawCascade = read(prim.attributes._WATER_CASCADE);
  const rawSkyEdge = readWorldBytes(doc, binary, prim.attributes[WORLD_SKY_EDGE_ATTRIBUTE]);
  const rawLightSt = readWorldBytes(doc, binary, prim.attributes[WORLD_LIGHT_ST_ATTRIBUTE]);
  const rawColor = read(prim.attributes.COLOR_0);
  const rawIndices = read(prim.indices) ?? Array.from({ length: rawPos.length / 3 }, (_, i) => i);
  const needsTan =
    prim.material !== undefined && doc.materials?.[prim.material]?.normalTexture !== undefined;
  const rawTan =
    read(prim.attributes.TANGENT) ??
    (needsTan && rawUvs && rawIndices.length >= 3
      ? computeOrthogonalTangents(rawPos, rawNorm, rawUvs, rawIndices)
      : undefined);
  return {
    rawPos,
    rawNorm,
    rawUvs,
    rawUv1,
    rawMotion: read(prim.attributes._WATER_MOTION),
    rawDepth,
    rawCascade,
    rawSkyEdge,
    rawLightSt,
    rawColor,
    rawIndices,
    rawTan,
  };
};

const isWaterMesh = (doc: GltfDocument, mesh: GltfMesh): boolean =>
  mesh.extras?.ashfoxRole === 'water' ||
  mesh.primitives.some((p) => {
    if (p.attributes._WATER_DEPTH !== undefined || p.attributes._WATER_CASCADE !== undefined) {
      return true;
    }
    const mat = p.material !== undefined ? doc.materials?.[p.material] : undefined;
    return (
      mat?.name === 'world_water' ||
      mat?.name === 'world_water_cascade' ||
      mat?.extras?.ashfoxWater !== undefined
    );
  });

const writeExtraStreamAccessors = (
  writer: MutableQuantizeState['writer'],
  s: ReturnType<typeof readRawPrimitiveStreams>,
  vCount: number,
  remap: Uint32Array | null,
): Partial<GltfPrimitive['attributes']> => {
  const float = (vals: number[] | undefined, size: 1 | 3) => {
    const ordered = remapOpt(vals, vCount, remap);
    return ordered === undefined ? undefined : writer.addFloatAccessor(ordered, size, false, 34962);
  };
  const byteView = (bytes: Uint8Array, normalized: boolean) =>
    addWorldByteAttribute(
      writer,
      remap === null
        ? bytes
        : Uint8Array.from(remapVertexAttribute(bytes, bytes.length / vCount, remap)),
      normalized,
    );
  const motion = float(s.rawMotion, 3);
  const depth = float(s.rawDepth, 1);
  const cascade = float(s.rawCascade, 3);
  return {
    ...(motion === undefined ? {} : { _WATER_MOTION: motion }),
    ...(depth === undefined ? {} : { _WATER_DEPTH: depth }),
    ...(cascade === undefined ? {} : { _WATER_CASCADE: cascade }),
    ...(s.rawSkyEdge ? { [WORLD_SKY_EDGE_ATTRIBUTE]: byteView(s.rawSkyEdge, true) } : {}),
    ...(s.rawLightSt ? { [WORLD_LIGHT_ST_ATTRIBUTE]: byteView(s.rawLightSt, false) } : {}),
  };
};

const rebuildQuantizedPrimitive = (
  st: MutableQuantizeState,
  prim: GltfPrimitive,
  bounds: PositionBounds,
  keepFloatFlow = false,
): GltfPrimitive => {
  const s = readRawPrimitiveStreams(st.doc, st.binary, prim);
  const vCount = s.rawPos.length / 3;
  const order = optimizeVertexCache(s.rawIndices, vCount);
  const normPos = normalizePositionsWithBounds(s.rawPos, bounds);
  const uvsOrdered = remapOpt(s.rawUvs, vCount, order.remap);
  const uvResult = uvsOrdered !== undefined ? encodeQuantizedUvs(uvsOrdered) : undefined;
  if (uvResult?.transform) st.usesTextureTransform = true;
  const mat = applyUvTransformMaterial(
    st.materials,
    prim.material,
    uvResult?.transform,
    st.matCache,
  );
  const accs = st.writer.addInterleavedVertexAccessors(
    remapOpt(normPos, vCount, order.remap)!,
    remapOpt(s.rawNorm, vCount, order.remap)!,
    uvResult?.normalizedUvs,
    undefined,
    remapOpt(s.rawColor, vCount, order.remap),
    remapOpt(s.rawTan, vCount, order.remap),
    true,
    remapOpt(s.rawUv1, vCount, order.remap),
    !keepFloatFlow,
  );
  const extra = writeExtraStreamAccessors(st.writer, s, vCount, order.remap);
  return {
    attributes: {
      POSITION: accs.position,
      NORMAL: accs.normal,
      ...(accs.tangent === undefined ? {} : { TANGENT: accs.tangent }),
      ...(accs.uv === undefined ? {} : { TEXCOORD_0: accs.uv }),
      ...(accs.uv1 === undefined ? {} : { TEXCOORD_1: accs.uv1 }),
      ...extra,
      ...vertexColorAttribute(accs.color),
    },
    indices: st.writer.addIndexAccessor(order.indices),
    ...(mat === undefined ? {} : { material: mat }),
    mode: prim.mode ?? 4,
  };
};

const computeMeshPositionBounds = (
  doc: GltfDocument,
  binary: Uint8Array,
  mesh: GltfMesh,
): PositionBounds =>
  computePositionsBounds(
    mesh.primitives.map((prim) => readAccessorValues(doc, binary, prim.attributes.POSITION)),
  );

const collectMeshBounds = (doc: GltfDocument, binary: Uint8Array): Map<number, PositionBounds> => {
  const accessors = doc.accessors ?? [];
  const meshBounds = new Map<number, PositionBounds>();
  (doc.meshes ?? []).forEach((mesh, idx) => {
    if (mesh.primitives.some((p) => primitiveNeedsQuantization(p, accessors))) {
      meshBounds.set(
        idx,
        isWaterMesh(doc, mesh)
          ? computeCanonicalWaterBounds(doc, binary, mesh)
          : computeMeshPositionBounds(doc, binary, mesh),
      );
    }
  });
  return meshBounds;
};

const buildQuantizedDocState = (
  doc: GltfDocument,
  binary: Uint8Array,
): {
  readonly writer: GltfBinaryWriter;
  readonly st: MutableQuantizeState;
  readonly baseViewCount: number;
} => {
  const writer = new GltfBinaryWriter();
  const baseViewCount = doc.bufferViews?.length ?? 0;
  writer.state.accessors.push(...(doc.accessors ?? []));
  for (const bv of doc.bufferViews ?? []) writer.state.bufferViews.push(bv);
  const st: MutableQuantizeState = {
    doc,
    binary,
    writer,
    materials: [...(doc.materials ?? [])],
    matCache: new Map(),
    usesTextureTransform: false,
  };
  return { writer, st, baseViewCount };
};

const buildNodeParentMap = (nodes: readonly GltfNode[]): Map<number, number> => {
  const parentIndex = new Map<number, number>();
  nodes.forEach((n, pi) => {
    for (const ci of n.children ?? []) parentIndex.set(ci, pi);
  });
  return parentIndex;
};

const canSplitParentQuantizedMesh = (node: GltfNode): boolean =>
  (node.children?.length ?? 0) > 0 &&
  node.skin === undefined &&
  !node.extensions?.EXT_mesh_gpu_instancing;

const attachChildQuantizedMesh = (
  nodes: GltfNode[],
  node: GltfNode,
  bounds: PositionBounds,
): void => {
  const leafIdx =
    nodes.push({
      ...(node.name ? { name: `${node.name}_mesh` } : {}),
      mesh: node.mesh,
      translation: [...bounds.center],
      scale: [...bounds.halfExtent],
    }) - 1;
  delete node.mesh;
  node.children = [leafIdx, ...node.children!];
};

const UNIT_BOUNDS: PositionBounds = {
  center: [0, 0, 0],
  halfExtent: [1, 1, 1],
};

const nodePositionBounds = (
  node: GltfNode,
  meshBounds: ReadonlyMap<number, PositionBounds>,
): PositionBounds | undefined => {
  if (node.mesh === undefined) return undefined;
  const isInstanced = node.extensions?.EXT_mesh_gpu_instancing !== undefined;
  return meshBounds.get(node.mesh) ?? (isInstanced ? UNIT_BOUNDS : undefined);
};

const remapQuantizedNode = (
  idx: number,
  nodes: GltfNode[],
  parentIndex: ReadonlyMap<number, number>,
  meshBounds: ReadonlyMap<number, PositionBounds>,
  doc: GltfDocument,
  binary: Uint8Array,
  writer: GltfBinaryWriter,
): void => {
  const node = nodes[idx]!;
  const bounds = nodePositionBounds(node, meshBounds);
  if (!bounds) return;
  if (canSplitParentQuantizedMesh(node)) {
    attachChildQuantizedMesh(nodes, node, bounds);
    return;
  }
  const pIdx = parentIndex.get(idx);
  const parent = pIdx !== undefined ? nodes[pIdx] : undefined;
  nodes[idx] = transformNodeForBounds(node, bounds, doc, binary, writer, parent);
};

const remapQuantizedNodes = (
  doc: GltfDocument,
  binary: Uint8Array,
  meshBounds: ReadonlyMap<number, PositionBounds>,
  writer: GltfBinaryWriter,
): NonNullable<GltfDocument['nodes']> => {
  const nodes = (doc.nodes ?? []).map((n) => ({
    ...n,
    ...(n.children ? { children: [...n.children] } : {}),
  }));
  const parentIndex = buildNodeParentMap(nodes);
  const baseCount = nodes.length;
  const visited = new Uint8Array(baseCount);
  const visit = (idx: number): void => {
    if (visited[idx]) return;
    visited[idx] = 1;
    const pIdx = parentIndex.get(idx);
    if (pIdx !== undefined) visit(pIdx);
    remapQuantizedNode(idx, nodes, parentIndex, meshBounds, doc, binary, writer);
  };
  for (let i = 0; i < baseCount; i += 1) visit(i);
  return nodes;
};

const remapQuantizedMeshesAndNodes = (
  doc: GltfDocument,
  binary: Uint8Array,
  meshBounds: ReadonlyMap<number, PositionBounds>,
  st: MutableQuantizeState,
  writer: GltfBinaryWriter,
): {
  readonly meshes: GltfMesh[];
  readonly nodes: NonNullable<GltfDocument['nodes']>;
} => {
  const accessors = doc.accessors ?? [];
  const shared = new WeakMap<GltfPrimitive, Map<string, GltfPrimitive>>();
  const quantize = (primitive: GltfPrimitive, bounds: PositionBounds, keepFloatFlow: boolean) => {
    if (!primitiveNeedsQuantization(primitive, accessors)) return primitive;
    let variants = shared.get(primitive);
    if (!variants) {
      variants = new Map();
      shared.set(primitive, variants);
    }
    const key = `${bounds.center}|${bounds.halfExtent}|${keepFloatFlow}`;
    const existing = variants.get(key);
    if (existing) return existing;
    const quantized = rebuildQuantizedPrimitive(st, primitive, bounds, keepFloatFlow);
    variants.set(key, quantized);
    return quantized;
  };
  const meshes = (doc.meshes ?? []).map((mesh, idx) => {
    const bounds = meshBounds.get(idx);
    if (!bounds) return mesh;
    const keepFloatFlow = isWaterMesh(doc, mesh);
    return {
      ...mesh,
      primitives: mesh.primitives.map((p) => quantize(p, bounds, keepFloatFlow)),
    };
  });
  return {
    meshes,
    nodes: remapQuantizedNodes(doc, binary, meshBounds, writer),
  };
};

export const quantizeGltfDocument = (compiled: CompiledGltf): CompiledGltf => {
  const { document: doc, binary } = compiled;
  const meshBounds = collectMeshBounds(doc, binary);
  const nodesWithChildren = doc.nodes ?? [];
  const hasNestedInstances = nodesWithChildren.some((node) =>
    node.children?.some((child) => nodesWithChildren[child]?.extensions?.EXT_mesh_gpu_instancing),
  );
  if (meshBounds.size === 0 && !hasNestedInstances) return compiled;

  const { writer, st, baseViewCount } = buildQuantizedDocState(doc, binary);
  const { meshes, nodes } = remapQuantizedMeshesAndNodes(doc, binary, meshBounds, st, writer);
  const used = new Set<GltfExtensionName>([
    ...(doc.extensionsUsed ?? []),
    'KHR_mesh_quantization',
    ...(st.usesTextureTransform ? ['KHR_texture_transform' as const] : []),
  ]);
  const required = new Set<GltfExtensionName>([
    ...(doc.extensionsRequired ?? []),
    'KHR_mesh_quantization',
  ]);
  const updatedDoc: GltfDocument = {
    ...doc,
    extensionsUsed: [...used],
    extensionsRequired: [...required],
    materials: st.materials,
    meshes,
    nodes,
    accessors: writer.state.accessors,
  };
  const compacted = compactBufferViews(
    updatedDoc,
    writer.state.bufferViews,
    binary,
    writer.toUint8Array(),
    baseViewCount,
  );
  return { ...compiled, ...compacted };
};
