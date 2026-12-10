import { canonicalJsonString, resolvePackedAtlasFilter } from '@ashfox/engine-core';
import { align4, clamp01 } from '@ashfox/internal-contracts';
import {
  compactBufferViews,
  encodeGlb,
  hasExclusiveAccessorSpan,
  readVec2Accessor,
  relativePackUri,
  writeVec2AccessorInPlace,
  type ExtraBinChunk,
  type GlbBufferView,
  type GlbJson,
  type GlbMaterial,
  type GlbTextureInfo,
  type GlbTextureTransform,
} from './glbCodec';
import type { PackedRect } from './raster';

export interface BuiltWorldAtlas {
  readonly filter: 'nearest' | 'linear';
  readonly width: number;
  readonly height: number;
  readonly basePath: string;
  readonly mrPath?: string;
  readonly normalPath?: string;
  readonly slotByKey: ReadonlyMap<string, PackedRect>;
}

export interface PropRewriteTarget {
  readonly fileIndex: number;
  readonly path: string;
  readonly gltf: GlbJson;
  binChunk: Uint8Array;
  binOwned?: boolean;
  extraChunks?: ExtraBinChunk[];
  extraBytes?: number;
  dirty?: boolean;
}

export interface MaterialRewritePlan {
  readonly atlas: BuiltWorldAtlas;
  readonly slotKey: string;
  readonly hasMr: boolean;
  readonly hasNormal: boolean;
  readonly baseColorFactor?: readonly [number, number, number, number];
  readonly metallicFactor: number;
  readonly roughnessFactor: number;
  readonly transform?: GlbTextureTransform;
}

const transformUv = (
  u: number,
  v: number,
  transform?: GlbTextureTransform,
): readonly [number, number] => {
  if (!transform) return [u, v];
  return [
    u * (transform.scale?.[0] ?? 1) + (transform.offset?.[0] ?? 0),
    v * (transform.scale?.[1] ?? 1) + (transform.offset?.[1] ?? 0),
  ];
};

const remapUvBuffer = (
  rawUvs: Float32Array,
  slot: PackedRect,
  atlasW: number,
  atlasH: number,
  transform?: GlbTextureTransform,
): Float32Array => {
  const out = new Float32Array(rawUvs.length);
  for (let i = 0; i < rawUvs.length; i += 2) {
    const [uEff, vEff] = transformUv(rawUvs[i]!, rawUvs[i + 1]!, transform);
    out[i] = (slot.x + clamp01(uEff) * slot.width) / atlasW;
    out[i + 1] = (slot.y + clamp01(vEff) * slot.height) / atlasH;
  }
  return out;
};

const appendChunkToProp = (prop: PropRewriteTarget, bytes: Uint8Array): number => {
  const baseTotal = prop.binChunk.byteLength + (prop.extraBytes ?? 0);
  const offset = align4(baseTotal);
  const pad = offset - baseTotal;
  (prop.extraChunks ??= []).push({ offset, bytes });
  prop.extraBytes = (prop.extraBytes ?? 0) + pad + bytes.byteLength;
  return offset;
};

const flushPropBinChunk = (prop: PropRewriteTarget): Uint8Array => {
  const extra = prop.extraChunks;
  if (!extra || extra.length === 0) return prop.binChunk;
  const merged = new Uint8Array(prop.binChunk.byteLength + (prop.extraBytes ?? 0));
  merged.set(prop.binChunk, 0);
  for (const chunk of extra) {
    merged.set(chunk.bytes, chunk.offset);
  }
  prop.binChunk = merged;
  prop.binOwned = true;
  prop.extraChunks = undefined;
  prop.extraBytes = 0;
  return merged;
};

const appendStandaloneUvAccessor = (prop: PropRewriteTarget, uvs: Float32Array): number => {
  const bytes = new Uint8Array(uvs.byteLength);
  const view = new DataView(bytes.buffer);
  let minU = Number.POSITIVE_INFINITY;
  let minV = Number.POSITIVE_INFINITY;
  let maxU = Number.NEGATIVE_INFINITY;
  let maxV = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < uvs.length; i += 2) {
    const u = uvs[i]!;
    const v = uvs[i + 1]!;
    minU = Math.min(minU, u);
    minV = Math.min(minV, v);
    maxU = Math.max(maxU, u);
    maxV = Math.max(maxV, v);
    view.setFloat32(i * 4, u, true);
    view.setFloat32(i * 4 + 4, v, true);
  }
  const offset = appendChunkToProp(prop, bytes);
  const bv: GlbBufferView = {
    buffer: 0,
    byteOffset: offset,
    byteLength: bytes.byteLength,
    target: 34962,
  };
  const views = (prop.gltf.bufferViews ??= []);
  const bvIdx = views.length;
  views.push(bv);
  const accessors = (prop.gltf.accessors ??= []);
  const accIdx = accessors.length;
  accessors.push({
    bufferView: bvIdx,
    componentType: 5126,
    count: uvs.length / 2,
    type: 'VEC2',
    min: [minU, minV],
    max: [maxU, maxV],
  });
  return accIdx;
};

const collectAccessorSignatures = (
  gltf: GlbJson,
  matPlan: ReadonlyMap<number, MaterialRewritePlan>,
): Map<number, Set<string>> => {
  const accSignatures = new Map<number, Set<string>>();
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives) {
      const accIdx = prim.attributes.TEXCOORD_0;
      if (accIdx === undefined) continue;
      const plan = prim.material !== undefined ? matPlan.get(prim.material) : undefined;
      const sig = plan
        ? `atlas:${plan.atlas.basePath}:${plan.slotKey}:${JSON.stringify(plan.transform ?? null)}`
        : 'raw';
      const set = accSignatures.get(accIdx) ?? new Set<string>();
      set.add(sig);
      accSignatures.set(accIdx, set);
    }
  }
  return accSignatures;
};

const remapPrimUv = (
  prop: PropRewriteTarget,
  prim: NonNullable<GlbJson['meshes']>[number]['primitives'][number],
  plan: MaterialRewritePlan,
  accSignatures: ReadonlyMap<number, ReadonlySet<string>>,
  updatedInPlace: Set<number>,
  clonedByKey: Map<string, number>,
): void => {
  const accIdx = prim.attributes.TEXCOORD_0!;
  const slot = plan.atlas.slotByKey.get(plan.slotKey)!;
  const rawUvs = readVec2Accessor(prop.gltf, prop.binChunk, accIdx)!;
  const remapped = remapUvBuffer(rawUvs, slot, plan.atlas.width, plan.atlas.height, plan.transform);
  const canMutate =
    (accSignatures.get(accIdx)?.size ?? 0) === 1 && hasExclusiveAccessorSpan(prop.gltf, accIdx);
  if (!canMutate) {
    const key = `${accIdx}:${plan.atlas.basePath}:${plan.slotKey}:${JSON.stringify(plan.transform ?? null)}`;
    let nextAcc = clonedByKey.get(key);
    if (nextAcc === undefined) {
      nextAcc = appendStandaloneUvAccessor(prop, remapped);
      clonedByKey.set(key, nextAcc);
    }
    prim.attributes.TEXCOORD_0 = nextAcc;
  } else if (!updatedInPlace.has(accIdx)) {
    flushPropBinChunk(prop);
    prop.binChunk = writeVec2AccessorInPlace(
      prop.gltf,
      prop.binChunk,
      accIdx,
      remapped,
      prop.binOwned === true,
    );
    prop.binOwned = true;
    updatedInPlace.add(accIdx);
  }
};

const remapPropUvs = (
  prop: PropRewriteTarget,
  matPlan: ReadonlyMap<number, MaterialRewritePlan>,
): void => {
  const accSignatures = collectAccessorSignatures(prop.gltf, matPlan);
  const updatedInPlace = new Set<number>();
  const clonedByKey = new Map<string, number>();
  for (const mesh of prop.gltf.meshes ?? []) {
    for (const prim of mesh.primitives) {
      const plan = prim.material !== undefined ? matPlan.get(prim.material) : undefined;
      if (plan) remapPrimUv(prop, prim, plan, accSignatures, updatedInPlace, clonedByKey);
    }
  }
};

const ensureAtlasTexture = (
  gltf: GlbJson,
  glbPath: string,
  targetPath: string,
  filter: 'nearest' | 'linear',
  label: string,
): number => {
  const images = (gltf.images ??= []);
  const samplers = (gltf.samplers ??= []);
  const textures = (gltf.textures ??= []);
  const uri = relativePackUri(glbPath, targetPath);
  let imgIdx = images.findIndex((i) => i.uri === uri);
  if (imgIdx < 0) {
    imgIdx = images.length;
    images.push({ uri, mimeType: 'image/png', name: label });
  }
  // The shared prop atlas is a packed atlas: the engine keeps it single-level.
  const { magFilter, minFilter } = resolvePackedAtlasFilter(filter);
  let samplerIdx = samplers.findIndex(
    (s) =>
      s.magFilter === magFilter &&
      s.minFilter === minFilter &&
      s.wrapS === 33071 &&
      s.wrapT === 33071,
  );
  if (samplerIdx < 0) {
    samplerIdx = samplers.length;
    samplers.push({ magFilter, minFilter, wrapS: 33071, wrapT: 33071 });
  }
  let texIdx = textures.findIndex((t) => t.source === imgIdx && t.sampler === samplerIdx);
  if (texIdx < 0) {
    texIdx = textures.length;
    textures.push({ source: imgIdx, sampler: samplerIdx, name: label });
  }
  return texIdx;
};

const compactIndexTable = <T>(
  items: readonly T[] | undefined,
  usedIndices: ReadonlySet<number>,
): { readonly kept: T[]; readonly remap: Map<number, number> } => {
  const kept: T[] = [];
  const remap = new Map<number, number>();
  (items ?? []).forEach((item, idx) => {
    if (!usedIndices.has(idx)) return;
    remap.set(idx, kept.length);
    kept.push(item);
  });
  return { kept, remap };
};

const isTexInfoObject = (val: unknown): val is GlbTextureInfo =>
  typeof val === 'object' && val !== null && 'index' in val && typeof val.index === 'number';

const walkExtTextureInfos = (node: unknown, visit: (info: GlbTextureInfo) => void): void => {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  for (const [key, val] of Object.entries(node)) {
    if (key.toLowerCase().endsWith('texture') && isTexInfoObject(val)) {
      visit(val);
    } else {
      walkExtTextureInfos(val, visit);
    }
  }
};

const forEachMaterialTexInfo = (mat: GlbMaterial, visit: (info: GlbTextureInfo) => void): void => {
  const pbr = mat.pbrMetallicRoughness;
  const slots = [
    pbr?.baseColorTexture,
    pbr?.metallicRoughnessTexture,
    mat.normalTexture,
    mat.occlusionTexture,
    mat.emissiveTexture,
  ];
  for (const info of slots) if (info) visit(info);
  walkExtTextureInfos(mat.extensions, visit);
};

const collectUsedTexIndices = (gltf: GlbJson): Set<number> => {
  const usedTex = new Set<number>();
  for (const mat of gltf.materials ?? []) {
    forEachMaterialTexInfo(mat, (info) => usedTex.add(info.index));
  }
  return usedTex;
};

const visitTextureSources = (
  tex: NonNullable<GlbJson['textures']>[number],
  visit: (source: number, update: (next: number) => void) => void,
): void => {
  if (tex.source !== undefined) visit(tex.source, (next) => (tex.source = next));
  for (const ext of Object.values(tex.extensions ?? {})) {
    if (ext && typeof ext === 'object' && typeof ext.source === 'number') {
      visit(ext.source, (next) => (ext.source = next));
    }
  }
};

const pruneUnusedTexturesAndImages = (gltf: GlbJson): void => {
  const texTable = compactIndexTable(gltf.textures, collectUsedTexIndices(gltf));
  for (const mat of gltf.materials ?? []) {
    forEachMaterialTexInfo(mat, (info) => {
      info.index = texTable.remap.get(info.index)!;
    });
  }
  const usedImg = new Set<number>();
  const usedSamp = new Set<number>();
  for (const t of texTable.kept) {
    visitTextureSources(t, (src) => usedImg.add(src));
    if (t.sampler !== undefined) usedSamp.add(t.sampler);
  }
  const imgTable = compactIndexTable(gltf.images, usedImg);
  const sampTable = compactIndexTable(gltf.samplers, usedSamp);
  for (const t of texTable.kept) {
    visitTextureSources(t, (src, update) => update(imgTable.remap.get(src)!));
    if (t.sampler !== undefined) t.sampler = sampTable.remap.get(t.sampler)!;
  }
  gltf.textures = texTable.kept;
  gltf.images = imgTable.kept;
  gltf.samplers = sampTable.kept;
};

const forEachPrimMaterialRef = (
  prim: NonNullable<GlbJson['meshes']>[number]['primitives'][number],
  visit: (matIndex: number, update: (next: number) => void) => void,
): void => {
  if (prim.material !== undefined) visit(prim.material, (next) => (prim.material = next));
  for (const mapping of prim.extensions?.KHR_materials_variants?.mappings ?? []) {
    if (typeof mapping.material === 'number') {
      visit(mapping.material, (next) => (mapping.material = next));
    }
  }
};

const collectUsedMaterialIndices = (gltf: GlbJson): Set<number> => {
  const used = new Set<number>();
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives) {
      forEachPrimMaterialRef(prim, (matIdx) => used.add(matIdx));
    }
  }
  return used;
};

const deduplicateAndPruneMaterials = (gltf: GlbJson): number => {
  const usedMatIndices = collectUsedMaterialIndices(gltf);
  const deduped: GlbMaterial[] = [];
  const matKeyToIdx = new Map<string, number>();
  const oldToNewMat = new Map<number, number>();
  (gltf.materials ?? []).forEach((mat, idx) => {
    if (!usedMatIndices.has(idx)) return;
    const { name: _ignored, ...functional } = mat;
    const key = canonicalJsonString(functional);
    const existing = matKeyToIdx.get(key);
    const nextIdx = existing ?? deduped.length;
    if (existing === undefined) {
      deduped.push(mat);
      matKeyToIdx.set(key, nextIdx);
    }
    oldToNewMat.set(idx, nextIdx);
  });
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives) {
      forEachPrimMaterialRef(prim, (matIdx, update) => update(oldToNewMat.get(matIdx)!));
    }
  }
  gltf.materials = deduped;
  pruneUnusedTexturesAndImages(gltf);
  return deduped.length;
};

const pruneExt = (list: readonly string[] | undefined): string[] | undefined => {
  const next = list?.filter((e) => e !== 'KHR_texture_transform');
  return next?.length ? next : undefined;
};

const stripUnusedTextureTransformExt = (gltf: GlbJson): void => {
  let stillUses = false;
  for (const m of gltf.materials ?? []) {
    forEachMaterialTexInfo(m, (info) => {
      if (info.extensions?.KHR_texture_transform !== undefined) stillUses = true;
    });
  }
  if (stillUses) return;
  gltf.extensionsUsed = pruneExt(gltf.extensionsUsed);
  gltf.extensionsRequired = pruneExt(gltf.extensionsRequired);
  if (!gltf.extensionsUsed) delete gltf.extensionsUsed;
  if (!gltf.extensionsRequired) delete gltf.extensionsRequired;
};

const texSlotInfo = (
  index: number | undefined,
  extra?: number,
  extraKey?: 'scale' | 'strength',
): GlbTextureInfo | undefined =>
  index === undefined
    ? undefined
    : { index, ...(extra !== undefined && extraKey ? { [extraKey]: extra } : {}) };

const buildRewrittenMaterial = (
  prop: PropRewriteTarget,
  prevMat: GlbMaterial,
  plan: MaterialRewritePlan,
): GlbMaterial => {
  const { atlas } = plan;
  const baseTexIdx = ensureAtlasTexture(
    prop.gltf,
    prop.path,
    atlas.basePath,
    atlas.filter,
    'world_props_atlas',
  );
  const mrTexIdx = atlas.mrPath
    ? ensureAtlasTexture(prop.gltf, prop.path, atlas.mrPath, atlas.filter, 'world_props_mr_atlas')
    : undefined;
  const normalTexIdx =
    plan.hasNormal && atlas.normalPath
      ? ensureAtlasTexture(
          prop.gltf,
          prop.path,
          atlas.normalPath,
          atlas.filter,
          'world_props_normal_atlas',
        )
      : undefined;
  const normalTexture = texSlotInfo(normalTexIdx, prevMat.normalTexture?.scale, 'scale');
  const occlusionTexture = prevMat.occlusionTexture
    ? texSlotInfo(mrTexIdx, prevMat.occlusionTexture.strength, 'strength')
    : undefined;
  const preserveMrFactors = plan.hasMr || mrTexIdx === undefined;
  return {
    ...(prevMat.name ? { name: prevMat.name } : {}),
    pbrMetallicRoughness: {
      baseColorTexture: { index: baseTexIdx },
      ...(plan.baseColorFactor ? { baseColorFactor: [...plan.baseColorFactor] } : {}),
      ...(mrTexIdx !== undefined ? { metallicRoughnessTexture: { index: mrTexIdx } } : {}),
      metallicFactor: preserveMrFactors ? plan.metallicFactor : 1,
      roughnessFactor: preserveMrFactors ? plan.roughnessFactor : 1,
    },
    ...(normalTexture ? { normalTexture } : {}),
    ...(occlusionTexture ? { occlusionTexture } : {}),
    ...(prevMat.doubleSided ? { doubleSided: true } : {}),
  };
};

/** Rewrite one parsed prop GLB's UVs and materials in memory without compacting or encoding. */
export const rewritePropGlbInPlace = (
  prop: PropRewriteTarget,
  matPlan: ReadonlyMap<number, MaterialRewritePlan>,
): number => {
  remapPropUvs(prop, matPlan);
  for (const [matIndex, plan] of matPlan.entries()) {
    prop.gltf.materials![matIndex] = buildRewrittenMaterial(
      prop,
      prop.gltf.materials![matIndex]!,
      plan,
    );
  }
  const materialsAfter = deduplicateAndPruneMaterials(prop.gltf);
  stripUnusedTextureTransformExt(prop.gltf);
  prop.dirty = true;
  return materialsAfter;
};

/** Compacts retained bufferViews once and encodes a dirty GLB target. */
export const finalizeGlbTarget = (target: PropRewriteTarget): Uint8Array => {
  const compacted = compactBufferViews(target.gltf, target.binChunk, target.extraChunks);
  target.binChunk = compacted;
  target.binOwned = true;
  target.extraChunks = undefined;
  target.extraBytes = 0;
  return encodeGlb(target.gltf, compacted);
};
