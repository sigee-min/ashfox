import { structureFaceSampler } from '../../../../compiler/structure/mesh/surfaceFaces';
import type { StructureProduct } from '../../../../compiler/structure/contract';
import {
  prepareStructureLightBake,
  type StructureBatchLight,
} from '../../../../compiler/structure/mesh/lightBake';
import type { ProjectDocument } from '../../../../model';
import type { TextureAsset } from '../../../../model/texture';
import { compareText } from '@ashfox/internal-contracts';
import type { CompiledGltf } from '../build';
import type { GltfMaterial, GltfSkin } from '../contract';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { optionalLinearVertexColors } from '../../../../textures/vertexColor';
import { computePositionsBounds, type PositionBounds } from '../mesh/vertexLayout';
import { compileGltfScene } from '../scene';
import { emitLod1PropNodes } from '../structure/propNode';
import { collapseStructureBatches } from '../structure/structureAtlas';
import { resolveLodMaterial as resolveMat } from './lodMat';
import {
  DEFAULT_MODEL_LOD_DISTANCES,
  DEFAULT_STRUCTURE_LOD_DISTANCES,
  buildColorLodMesh,
  buildLodDocumentMetadata,
  finalizeLodGltf,
  initLodState,
  lodTransformProps,
  type AttachLodOptions,
  type CompiledGltfWithLod,
  type GltfLodNode,
  type LodEmitState,
  type QMesh,
} from './lodState';
import { buildModelLod1Document, buildModelLod2Mesh } from './modelLod';

/** Index existing materials by their serialized payload, the key resolveLodMaterial uses. */
export const buildLod1BaseMatMap = (materials: readonly GltfMaterial[]): Map<string, number> => {
  const mats = new Map<string, number>();
  materials.forEach((m, i) => {
    const key = JSON.stringify(m);
    if (!mats.has(key)) mats.set(key, i);
  });
  return mats;
};

const resolveLod1Texture = (
  product: StructureProduct,
  st: StructureLodState,
  collapsedTex: Readonly<Record<string, TextureAsset>>,
  texId: string,
): TextureAsset | undefined => {
  const t = collapsedTex[texId];
  if (!t) return undefined;
  if (!st.textures.some((existing) => existing.name === t.name)) return t;
  const base = st.baseTextures.get(t.name);
  if (base?.source.contentHash === t.source.contentHash) return t;
  if (t.id !== t.name) return { ...t, name: t.id };
  const prefix = `${product.id}_lod1_`;
  return { ...t, id: prefix + t.id, name: prefix + t.name };
};

interface StructureLodState extends LodEmitState {
  readonly baseTextures: ReadonlyMap<string, TextureAsset>;
  readonly additionalTextures: Map<number, TextureAsset>;
}

const recordLodTexture = (
  st: StructureLodState,
  initialCount: number,
  texture: TextureAsset | undefined,
  material: number | undefined,
): void => {
  if (!texture || material === undefined) return;
  const index = st.materials[material]!.pbrMetallicRoughness.baseColorTexture!.index;
  if (index >= initialCount) st.additionalTextures.set(index, texture);
};

const buildStructLod1 = (
  product: StructureProduct,
  st: StructureLodState,
  sampleLight: StructureBatchLight,
): QMesh | undefined => {
  const lod1 = product.lodLevels?.lod1;
  const rawActive =
    lod1?.batches.filter((b) => b.indices.length > 0 && b.positions.length > 0) ?? [];
  if (!lod1 || (rawActive.length === 0 && st.bakedLod1Prims.length === 0)) return undefined;
  const collapsed = collapseStructureBatches(
    rawActive,
    { ...st.propTextures, ...lod1.textures },
    st.bakedLod1Prims,
    `${product.id}_lod1_atlas`,
    new Set(['opaque']),
  );
  const active = collapsed.batches;
  const mats = buildLod1BaseMatMap(st.materials);
  const bounds = computePositionsBounds(active.map((b) => b.positions));
  const sampleFaces = structureFaceSampler(product);
  const prims = active.map((b) => {
    const tiles = collapsed.textures[b.textureId]?.surfaceTiles;
    const faces = tiles?.length ? sampleFaces(b) : undefined;
    return compileQuantizedGltfPrimitive(
      st.writer,
      b.positions,
      b.normals,
      b.uvs.length ? b.uvs : undefined,
      b.indices,
      bounds,
      (uvTx) => {
        const texture = resolveLod1Texture(product, st, collapsed.textures, b.textureId);
        const initialCount = st.textures.length;
        const material = resolveMat(st, texture, b.layer, mats, uvTx, collapsed.preEncoded);
        recordLodTexture(st, initialCount, texture, material);
        return material;
      },
      optionalLinearVertexColors(b.colors, 3),
      (matIdx) => matIdx !== undefined && st.materials[matIdx]?.normalTexture !== undefined,
      undefined,
      undefined,
      faces?.exposure,
      sampleLight(b),
      collapsed.textures[b.textureId]?.pbr?.pomDepthM && b.pomBounds.length
        ? b.pomBounds
        : undefined,
      faces?.faceEdge,
      faces?.faceSt,
    );
  });
  return {
    meshIdx:
      st.meshes.push({
        name: `${product.id}_lod1`,
        primitives: prims,
        extras: { ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
      }) - 1,
    bounds,
  };
};

const collectStructLod1Kids = (
  product: StructureProduct,
  st: StructureLodState,
  sampleLight: StructureBatchLight,
  customBounds?: ReadonlyMap<string, PositionBounds>,
): number[] => {
  const propRes = emitLod1PropNodes(st.nodes, st.meshes, st.writer, product, customBounds);
  if (propRes.usesGpuInstancing) st.usesGpuInstancing = true;
  const l1Voxel = buildStructLod1(product, st, sampleLight);
  const l1Kids = [...propRes.props];
  if (l1Voxel) {
    l1Kids.unshift(
      st.nodes.push({
        name: `${product.id}_lod1_voxels`,
        mesh: l1Voxel.meshIdx,
        ...lodTransformProps(st, l1Voxel.bounds),
        extras: { ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
      }) - 1,
    );
  }
  return l1Kids;
};

const assembleStructureHierarchy = (
  compiled: CompiledGltf,
  st: LodEmitState,
  product: StructureProduct,
  l1Kids: number[],
  l2Voxel: QMesh | undefined,
  meta: ReturnType<typeof buildLodDocumentMetadata>,
): CompiledGltfWithLod => {
  const sceneRoots = compiled.document.scenes[0]?.nodes ?? [0];
  const reuseRoot =
    sceneRoots.length === 1 &&
    sceneRoots[0] === 0 &&
    st.nodes[0] !== undefined &&
    st.nodes[0]!.mesh === undefined;
  const l0Children = reuseRoot ? [...(st.nodes[0]!.children ?? [])] : [...sceneRoots];
  const l0Idx =
    st.nodes.push({
      name: `${product.id}_LOD0`,
      ...(l0Children.length ? { children: l0Children } : {}),
      extras: { ashfoxTier: 0, ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
    }) - 1;
  const l1Idx =
    st.nodes.push({
      name: `${product.id}_LOD1`,
      ...(l1Kids.length ? { children: l1Kids } : {}),
      extras: { ashfoxTier: 1, ashfoxRole: 'structure_shell', ashfoxCastShadow: true },
    }) - 1;
  const l2Idx =
    st.nodes.push({
      name: `${product.id}_LOD2`,
      ...(l2Voxel ? { mesh: l2Voxel.meshIdx, ...lodTransformProps(st, l2Voxel.bounds) } : {}),
      extras: { ashfoxTier: 2, ashfoxRole: 'structure_shell', ashfoxCastShadow: false },
    }) - 1;
  if (reuseRoot) {
    st.nodes[0] = {
      ...st.nodes[0]!,
      children: [l0Idx, l1Idx, l2Idx],
      extras: { ...(st.nodes[0]!.extras ?? {}), ashfoxLod: meta },
    };
    return finalizeLodGltf(compiled, st, [0]);
  }
  const wrapIdx =
    st.nodes.push({
      name: product.id,
      children: [l0Idx, l1Idx, l2Idx],
      extras: { ashfoxLod: meta },
    }) - 1;
  return finalizeLodGltf(compiled, st, [wrapIdx]);
};

/** Attach `[LOD0, LOD1, LOD2]` directly as children of root `nodes[0]` with `ashfoxLod` extras. */
export const attachStructureLods = (
  compiled: CompiledGltf,
  product: StructureProduct,
  options: AttachLodOptions & { readonly sampleLight?: StructureBatchLight } = {},
): CompiledGltfWithLod & { readonly additionalTextures: ReadonlyMap<number, TextureAsset> } => {
  const additionalTextures = new Map<number, TextureAsset>();
  const lods = product.lodLevels;
  const rootHasLod = compiled.document.nodes[0]?.extras?.ashfoxLod !== undefined;
  if (!lods || rootHasLod)
    return {
      ...compiled,
      additionalTextures,
      document: { ...compiled.document, nodes: compiled.document.nodes.map((n) => ({ ...n })) },
    };
  const baseTextures = new Map(
    Object.values(product.bakedMesh.textures).map((texture) => [texture.name, texture] as const),
  );
  const st = Object.assign(initLodState(compiled, options), { additionalTextures, baseTextures });
  const sampleLight = options.sampleLight ?? prepareStructureLightBake(product);
  const l1Kids = collectStructLod1Kids(product, st, sampleLight, options.customBounds);
  const b2 = lods.lod2.batches.find((b) => b.indices.length > 0 && b.positions.length > 0);
  const l2Voxel = b2
    ? buildColorLodMesh(
        st,
        `${product.id}_lod2`,
        `${product.id}_lod2_horizon`,
        b2.positions,
        b2.normals,
        b2.indices,
        b2.colors,
        sampleLight(b2),
      )
    : undefined;
  if (l2Voxel) {
    st.meshes[l2Voxel.meshIdx]!.extras = { ashfoxRole: 'structure_shell', ashfoxCastShadow: false };
  }
  const [w, h, d] = product.grid.size;
  const meta = buildLodDocumentMetadata(
    options.distances ?? DEFAULT_STRUCTURE_LOD_DISTANCES,
    [0, h * 0.5, 0, Math.hypot(w, h, d) * 0.5],
    options.hysteresis,
  );
  return {
    ...assembleStructureHierarchy(compiled, st, product, l1Kids, l2Voxel, meta),
    additionalTextures,
  };
};

const populateLod1MapsByName = (
  doc: ProjectDocument,
  materials: readonly GltfMaterial[],
  matMap: Map<string, number>,
  ssMap: Map<string, number>,
): void => {
  for (const t of Object.values(doc.textures).sort((a, b) => compareText(a.id, b.id))) {
    const i = materials.findIndex((m) => m.name === t.name);
    const s = materials.findIndex((m) => m.name === `${t.name} (front-sided)`);
    if (i >= 0) matMap.set(t.id, i);
    if (s >= 0) ssMap.set(t.id, s);
  }
};

const collectLod1MaterialMaps = (
  doc: ProjectDocument,
  materials: readonly GltfMaterial[],
  atlasMeta?: CompiledGltf['atlasMeta'],
) => {
  const [matMap, ssMap] = [new Map<string, number>(), new Map<string, number>()];
  if (atlasMeta) {
    atlasMeta.materialByTextureId.forEach((v, k) => matMap.set(k, v));
    atlasMeta.singleSidedMaterialByTextureId.forEach((v, k) => ssMap.set(k, v));
  } else {
    populateLod1MapsByName(doc, materials, matMap, ssMap);
  }
  const normalMaterialIndices = new Set<number>();
  materials.forEach((m, idx) => {
    if (m.normalTexture !== undefined) normalMaterialIndices.add(idx);
  });
  return { matMap, ssMap, normalMaterialIndices, uvRectByTextureId: atlasMeta?.uvRectByTextureId };
};

const appendLod1Model = (
  doc: ProjectDocument,
  st: LodEmitState,
  baseById: ReadonlyMap<string, number>,
  atlasMeta?: CompiledGltf['atlasMeta'],
) => {
  const { matMap, ssMap, normalMaterialIndices, uvRectByTextureId } = collectLod1MaterialMaps(
    doc,
    st.materials,
    atlasMeta,
  );
  const l1 = compileGltfScene(buildModelLod1Document(doc), {
    writer: st.writer,
    materialByTextureId: matMap,
    singleSidedMaterialByTextureId: ssMap,
    normalMaterialIndices,
    uvRectByTextureId,
    unitScale: 1 / 16,
  });
  const [mOff, sOff] = [st.meshes.length, st.skins.length];
  st.meshes.push(...l1.meshes);
  const mapJoint = (j: number) => baseById.get(l1.nodes[j]?.extras?.ashfoxId ?? '') ?? j;
  for (const s of l1.skins) {
    const c: GltfSkin = { ...s, joints: s.joints.map(mapJoint) };
    if (c.inverseBindMatrices !== undefined) c.inverseBindMatrices += st.aOff;
    if (c.skeleton !== undefined) c.skeleton = mapJoint(c.skeleton);
    st.skins.push(c);
  }
  return l1.nodes
    .filter((n) => n.mesh !== undefined)
    .map((n) => ({
      ...n,
      mesh: n.mesh! + mOff,
      ...(n.skin !== undefined ? { skin: n.skin + sOff } : {}),
    }));
};

const pushLod1ModelNode = (st: LodEmitState, id: string, meshes: GltfLodNode[]): number => {
  if (meshes.length <= 1) return st.nodes.push({ ...(meshes[0] ?? {}), name: `${id}_LOD1` }) - 1;
  const children = meshes.map((m) => st.nodes.push({ ...m }) - 1);
  return st.nodes.push({ name: `${id}_LOD1`, children }) - 1;
};

/** Attach LOD0, LOD1, and LOD2 nodes directly in scene roots with canonical `ashfoxTier`/`ashfoxLod` extras. */
export const attachModelLods = (
  compiled: CompiledGltf,
  sourceDocument: ProjectDocument,
  options: AttachLodOptions = {},
): CompiledGltfWithLod => {
  if (compiled.document.nodes.some((n) => n.extras?.ashfoxLod !== undefined))
    return {
      ...compiled,
      document: { ...compiled.document, nodes: compiled.document.nodes.map((n) => ({ ...n })) },
    };
  const st = initLodState(compiled, options);
  const baseById = new Map<string, number>();
  st.nodes.forEach((n, i) => n.extras?.ashfoxId && baseById.set(n.extras.ashfoxId, i));
  const [l1Meshes, l2] = [
    appendLod1Model(sourceDocument, st, baseById, compiled.atlasMeta),
    buildModelLod2Mesh(sourceDocument),
  ];
  const l1Idx = pushLod1ModelNode(st, sourceDocument.id, l1Meshes);
  st.nodes[l1Idx]!.extras = { ...(st.nodes[l1Idx]!.extras ?? {}), ashfoxTier: 1 };
  const l2Res = buildColorLodMesh(
    st,
    `${sourceDocument.id}_lod2`,
    `${sourceDocument.id}_lod2_proxy`,
    l2.positions,
    l2.normals,
    l2.indices,
    l2.colors,
  );
  const l2Idx =
    st.nodes.push({
      name: `${sourceDocument.id}_LOD2`,
      ...(l2Res ? { mesh: l2Res.meshIdx, ...lodTransformProps(st, l2Res.bounds) } : {}),
      extras: { ashfoxTier: 2, ashfoxCastShadow: false },
    }) - 1;
  const meta = buildLodDocumentMetadata(
    options.distances ?? DEFAULT_MODEL_LOD_DISTANCES,
    l2.sphere,
    options.hysteresis,
  );
  const roots = [...(compiled.document.scenes[0]?.nodes ?? [])];
  const meshRoots = roots.filter((idx) => st.nodes[idx]?.mesh !== undefined);
  const boneRoots = roots.filter((idx) => st.nodes[idx]?.mesh === undefined);
  const l0Idx =
    meshRoots.length === 1
      ? meshRoots[0]!
      : st.nodes.push({
          name: `${sourceDocument.id}_LOD0`,
          ...(meshRoots.length > 0 ? { children: meshRoots } : {}),
        }) - 1;
  const prev = st.nodes[l0Idx]!;
  st.nodes[l0Idx] = {
    ...prev,
    name: `${sourceDocument.id}_LOD0`,
    extras: { ...(prev.extras ?? {}), ashfoxTier: 0, ashfoxLod: meta },
  };
  return finalizeLodGltf(compiled, st, [...boneRoots, l0Idx, l1Idx, l2Idx]);
};
