import { POM_BOUNDS_ATTRIBUTE } from '../../../../library/sdk/spec/surface';
import { canonicalJsonString } from '@ashfox/engine-core/exports/digest';
import { resolvePackedAtlasFilter } from '@ashfox/engine-core/exports/atlas';
import { align4, clamp01 } from '@ashfox/internal-contracts';
import {
  accessorByteSpan,
  compactBufferViews,
  encodeGlb,
  relativePackUri,
  type GlbJson,
  type GlbMaterial,
  type GlbPrimitive,
  type GlbTextureInfo,
  type GlbTextureTransform,
} from './glbCodec';
import { rewriteUvAccessorViews, type UvOutput } from './glbUv';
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
  extraChunks?: Map<number, Uint8Array>;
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

const appendChunkToProp = (prop: PropRewriteTarget, bytes: Uint8Array): number => {
  const baseTotal = prop.binChunk.byteLength + (prop.extraBytes ?? 0);
  const offset = align4(baseTotal);
  const pad = offset - baseTotal;
  (prop.extraChunks ??= new Map()).set(offset, bytes);
  prop.extraBytes = (prop.extraBytes ?? 0) + pad + bytes.byteLength;
  return offset;
};

type AccessorSpan = NonNullable<ReturnType<typeof accessorByteSpan>>;

const indexAccessorSpans = (gltf: GlbJson): Map<number, AccessorSpan[]> => {
  const byView = new Map<number, AccessorSpan[]>();
  (gltf.accessors ?? []).forEach((_, idx) => {
    const span = accessorByteSpan(gltf, idx);
    if (!span) return;
    const spans = byView.get(span.bv) ?? [];
    spans.push(span);
    byView.set(span.bv, spans);
  });
  return byView;
};

const validLaneSpan = ({ stride, start, elemBytes }: AccessorSpan): boolean =>
  stride === undefined || (stride > 0 && stride <= 256 && (start % stride) + elemBytes <= stride);

const indexLaneSpans = (spans: readonly AccessorSpan[]): Map<number, AccessorSpan[]> => {
  const lanes = new Map<number, AccessorSpan[]>();
  for (const span of spans) {
    const start = span.stride ? span.start % span.stride : 0;
    const end = span.stride ? start + span.elemBytes : 1;
    for (let lane = start; lane < end; lane += 1) {
      const list = lanes.get(lane) ?? [];
      list.push(span);
      lanes.set(lane, list);
    }
  }
  return lanes;
};

const markOverlappingSpans = (spans: AccessorSpan[], overlapping: Set<number>): void => {
  spans.sort((a, b) => a.start - b.start);
  let precedingEnd = -Infinity;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    if (precedingEnd > span.start || (spans[i + 1]?.start ?? Infinity) < span.end) {
      overlapping.add(span.idx);
    }
    precedingEnd = Math.max(precedingEnd, span.end);
  }
};

const protectedBufferViews = (gltf: GlbJson): Set<number> => {
  const protectedViews = new Set<number>();
  for (const img of gltf.images ?? []) {
    if (img.bufferView !== undefined) protectedViews.add(img.bufferView);
  }
  for (const acc of gltf.accessors ?? []) {
    if (acc.sparse?.indices) protectedViews.add(acc.sparse.indices.bufferView);
    if (acc.sparse?.values) protectedViews.add(acc.sparse.values.bufferView);
  }
  return protectedViews;
};

// Interleaved lanes are bounded by glTF's maximum stride, so sorting intervals
// once per lane avoids pairwise full-accessor scans even for densely aliased views.
const indexNonExclusiveAccessors = (gltf: GlbJson): Set<number> => {
  const overlapping = new Set<number>();
  const protectedViews = protectedBufferViews(gltf);
  for (const [view, spans] of indexAccessorSpans(gltf)) {
    if (protectedViews.has(view) || !spans.every(validLaneSpan)) {
      for (const span of spans) overlapping.add(span.idx);
      continue;
    }
    if (spans.length < 2) continue;
    for (const lane of indexLaneSpans(spans).values()) {
      if (lane.length > 1) markOverlappingSpans(lane, overlapping);
    }
  }
  return overlapping;
};

interface AccessorRewrite {
  readonly plan: MaterialRewritePlan;
  readonly primitives: GlbPrimitive[];
  readonly attribute: 'TEXCOORD_0' | typeof POM_BOUNDS_ATTRIBUTE;
}

const rewriteSignature = (plan: MaterialRewritePlan): string =>
  JSON.stringify([
    plan.atlas.basePath,
    plan.slotKey,
    plan.transform?.offset ?? [0, 0],
    plan.transform?.scale ?? [1, 1],
  ]);

const collectPrimitiveRewrite = (
  prim: GlbPrimitive,
  plan: MaterialRewritePlan | undefined,
  rewrites: Map<number, Map<string, AccessorRewrite>>,
  raw: Set<number>,
): void => {
  if (prim.indices !== undefined) raw.add(prim.indices);
  for (const [attribute, idx] of Object.entries(prim.attributes)) {
    if (!plan || (attribute !== 'TEXCOORD_0' && attribute !== POM_BOUNDS_ATTRIBUTE)) {
      raw.add(idx);
      continue;
    }
    const signatures = rewrites.get(idx) ?? new Map<string, AccessorRewrite>();
    const key = rewriteSignature(plan);
    const group: AccessorRewrite = signatures.get(key) ?? { plan, attribute, primitives: [] };
    group.primitives.push(prim);
    signatures.set(key, group);
    rewrites.set(idx, signatures);
  }
};

const uvOutput = ({ plan, primitives, attribute }: AccessorRewrite): UvOutput => {
  const { atlas, transform } = plan;
  const slot = atlas.slotByKey.get(plan.slotKey)!;
  const [sx, sy] = transform?.scale ?? [1, 1];
  const [ox, oy] = transform?.offset ?? [0, 0];
  return {
    u: (u) => (slot.x + clamp01(u * sx + ox) * slot.width) / atlas.width,
    v: (v) => (slot.y + clamp01(v * sy + oy) * slot.height) / atlas.height,
    bind: (idx) => {
      for (const prim of primitives) prim.attributes[attribute] = idx;
    },
  };
};

const remapPropUvs = (
  prop: PropRewriteTarget,
  matPlan: ReadonlyMap<number, MaterialRewritePlan>,
): void => {
  const rewrites = new Map<number, Map<string, AccessorRewrite>>();
  const raw = new Set<number>();
  for (const mesh of prop.gltf.meshes ?? []) {
    for (const prim of mesh.primitives) {
      const plan = prim.material !== undefined ? matPlan.get(prim.material) : undefined;
      collectPrimitiveRewrite(prim, plan, rewrites, raw);
    }
  }
  const outputs = new Map<number, UvOutput[]>();
  for (const [idx, groups] of rewrites) outputs.set(idx, Array.from(groups.values(), uvOutput));
  const protectedIndices = indexNonExclusiveAccessors(prop.gltf);
  for (const idx of raw) protectedIndices.add(idx);
  rewriteUvAccessorViews(prop.gltf, prop.binChunk, outputs, protectedIndices, (bytes) =>
    appendChunkToProp(prop, bytes),
  );
};

const firstIndices = <T>(items: T[], key: (item: T) => string | undefined) => {
  const indices = new Map<string, number>();
  items.forEach((item, i) => {
    const id = key(item);
    if (id !== undefined && !indices.has(id)) indices.set(id, i);
  });
  return (item: T) => {
    const id = key(item)!;
    const existing = indices.get(id);
    if (existing !== undefined) return existing;
    const idx = items.push(item) - 1;
    indices.set(id, idx);
    return idx;
  };
};

const indexAtlasTextures = ({ gltf, path }: PropRewriteTarget) => {
  const image = firstIndices((gltf.images ??= []), (i) => i.uri);
  const sampler = firstIndices((gltf.samplers ??= []), (s) =>
    s.wrapS === 33071 && s.wrapT === 33071 ? `${s.magFilter}:${s.minFilter}` : undefined,
  );
  const texture = firstIndices((gltf.textures ??= []), (t) => `${t.source}:${t.sampler}`);
  return (targetPath: string, filter: BuiltWorldAtlas['filter'], name: string) => {
    const source = image({ uri: relativePackUri(path, targetPath), mimeType: 'image/png', name });
    const { magFilter, minFilter } = resolvePackedAtlasFilter(filter);
    const idx = sampler({ magFilter, minFilter, wrapS: 33071, wrapT: 33071 });
    return texture({ source, sampler: idx, name });
  };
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

function remapAtlasLayers(extras: NonNullable<GlbMaterial['extras']>, plan: MaterialRewritePlan) {
  const meta = extras.ashfoxTerrainArray as
    { rects?: readonly (readonly [number, number, number, number])[] } | undefined;
  if (!meta?.rects) return extras;
  const { atlas } = plan;
  const slot = atlas.slotByKey.get(plan.slotKey)!;
  const rects = meta.rects.map(([x, y, w, h]) => [
    (slot.x + x * slot.width) / atlas.width,
    (slot.y + y * slot.height) / atlas.height,
    (w * slot.width) / atlas.width,
    (h * slot.height) / atlas.height,
  ]);
  return { ...extras, ashfoxTerrainArray: { ...meta, rects } };
}
const buildRewrittenMaterial = (
  ensureAtlasTexture: ReturnType<typeof indexAtlasTextures>,
  prevMat: GlbMaterial,
  plan: MaterialRewritePlan,
): GlbMaterial => {
  const { atlas } = plan;
  const baseTexIdx = ensureAtlasTexture(atlas.basePath, atlas.filter, 'world_props_atlas');
  const mrTexIdx = atlas.mrPath
    ? ensureAtlasTexture(atlas.mrPath, atlas.filter, 'world_props_mr_atlas')
    : undefined;
  const normalTexIdx =
    plan.hasNormal && atlas.normalPath
      ? ensureAtlasTexture(atlas.normalPath, atlas.filter, 'world_props_normal_atlas')
      : undefined;
  const normalTexture = texSlotInfo(normalTexIdx, prevMat.normalTexture?.scale, 'scale');
  const occlusionTexture = prevMat.occlusionTexture
    ? texSlotInfo(mrTexIdx, prevMat.occlusionTexture.strength, 'strength')
    : undefined;
  const preserveMrFactors = plan.hasMr || mrTexIdx === undefined;
  return {
    ...(prevMat.extras ? { extras: remapAtlasLayers(prevMat.extras, plan) } : {}),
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
  const ensure = indexAtlasTextures(prop);
  const mats = prop.gltf.materials!;
  for (const [matIndex, plan] of matPlan.entries()) {
    mats[matIndex] = buildRewrittenMaterial(ensure, mats[matIndex]!, plan);
  }
  const materialsAfter = deduplicateAndPruneMaterials(prop.gltf);
  stripUnusedTextureTransformExt(prop.gltf);
  prop.dirty = true;
  return materialsAfter;
};

/** Compacts retained bufferViews once and encodes a dirty GLB target. */
export const finalizeGlbTarget = (target: PropRewriteTarget): Uint8Array => {
  const compacted = compactBufferViews(target.gltf, target.binChunk, target.extraChunks);
  const result = encodeGlb(target.gltf, compacted);
  const start = result.byteLength - align4(compacted.byteLength);
  target.binChunk = result.subarray(start, start + compacted.byteLength);
  target.extraChunks = undefined;
  target.extraBytes = 0;
  return result;
};
