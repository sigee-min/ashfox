import { decodePngBase64Rgba, decodePngBytesRgba } from '../../../../audit/raster/pngDecode';
import type { AssetId, ProjectDocument, SceneNode, TextureAsset } from '../../../../model';
import { resolveMaterialPolicy } from '../../../../model/materialPolicy';
import { resolvePackedAtlasFilter } from '../../../../model/textureFilter';
import { effectivelyVisibleSceneNodeIds } from '../../../../sceneVisibility';
import type { PackedAtlasLayout } from '../../../../textures/atlas/contract';
import { packShelfAtlas } from '../../../../textures/atlas/pack';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import {
  canonicalRgbaBackingBuffer,
  rasterizeTexture,
} from '../../../../textures/textureRecipe/raster';
import type { ExportAdaptedDocument } from '../../../adapter';
import type { ResolvedBlob } from '../../../contract';
import {
  blitAtlasAuxChannel,
  blitPaddedRgba,
  ensureGltfSampler,
  wrapCanonicalRgba,
  type MegaAtlasRect,
} from './atlasPack';
import type { GltfBinaryWriter } from '../mesh/binary';
import type { GltfImage, GltfMaterial, GltfSampler, GltfTexture } from '../contract';
import { createGltfMaterial } from './material';

export interface NodeTextureUsage {
  readonly planeTextureIds: ReadonlySet<string>;
  readonly nonPlaneTextureIds: ReadonlySet<string>;
  readonly tiledTextureIds: ReadonlySet<string>;
}

const ATLAS_PAD_PX = 2;

const faceUvOutOfRange = (
  uv: readonly [number, number, number, number] | undefined,
  tex: TextureAsset | undefined,
): boolean => {
  if (!uv || !tex) return false;
  const minU = Math.min(uv[0], uv[2]);
  const maxU = Math.max(uv[0], uv[2]);
  const minV = Math.min(uv[1], uv[3]);
  const maxV = Math.max(uv[1], uv[3]);
  return minU < -1e-4 || minV < -1e-4 || maxU > tex.width + 1e-4 || maxV > tex.height + 1e-4;
};

const scanNodeFaces = (
  node: SceneNode,
  textures: Readonly<Record<string, TextureAsset>>,
  planeIds: Set<string>,
  nonPlaneIds: Set<string>,
  tiledIds: Set<string>,
): void => {
  if (node.kind === 'bone' || node.kind === 'locator') return;
  const target = node.kind === 'plane' ? planeIds : nonPlaneIds;
  for (const face of Object.values(node.faces)) {
    if (!face.enabled || face.textureId === null) continue;
    target.add(face.textureId);
    if (faceUvOutOfRange(face.uv, textures[face.textureId])) tiledIds.add(face.textureId);
  }
};

/** Collect visible plane vs non-plane texture usage and out-of-bounds tiled textures. */
export const collectNodeTextureUsage = (document: ProjectDocument): NodeTextureUsage => {
  const visible = effectivelyVisibleSceneNodeIds(document);
  const planeTextureIds = new Set<string>();
  const nonPlaneTextureIds = new Set<string>();
  const tiledTextureIds = new Set<string>();
  for (const node of Object.values(document.scene.nodes)) {
    if (!visible.has(node.id)) continue;
    scanNodeFaces(node, document.textures, planeTextureIds, nonPlaneTextureIds, tiledTextureIds);
  }
  return { planeTextureIds, nonPlaneTextureIds, tiledTextureIds };
};

const resampleRgba = (
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array => {
  if (sw === dw && sh === dh) return src;
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y += 1) {
    const sy = Math.min(sh - 1, Math.floor((y * sh) / dh));
    for (let x = 0; x < dw; x += 1) {
      const sx = Math.min(sw - 1, Math.floor((x * sw) / dw));
      const si = (sy * sw + sx) * 4;
      const di = (y * dw + x) * 4;
      out[di] = src[si]!;
      out[di + 1] = src[si + 1]!;
      out[di + 2] = src[si + 2]!;
      out[di + 3] = src[si + 3]!;
    }
  }
  return out;
};

interface ResolvedTexRgba {
  readonly tex: TextureAsset;
  readonly base: Uint8Array;
  readonly mr?: Uint8Array;
  readonly normal?: Uint8Array;
  readonly masked: boolean;
}

const resolveTextureRgba = (
  document: ExportAdaptedDocument,
  tex: TextureAsset,
  planeTextureIds: ReadonlySet<string>,
  resolvedTextures: ReadonlyMap<AssetId, ResolvedBlob> | undefined,
): ResolvedTexRgba | null => {
  if (tex.source.contentType !== 'image/png') return null;
  let baseBytes: Uint8Array | undefined;
  if (tex.raster) {
    const r = rasterizeTexture(document, tex);
    baseBytes = canonicalRgbaBackingBuffer(r.rgba) ?? r.rgba.copy();
  } else {
    const resolved = resolvedTextures?.get(tex.id);
    const decoded = resolved ? decodePngBytesRgba(resolved.bytes) : null;
    if (!decoded || decoded.width !== tex.width || decoded.height !== tex.height) return null;
    baseBytes = decoded.rgba;
  }
  const mrDec = tex.pbr?.metallicRoughnessPngBase64
    ? decodePngBase64Rgba(tex.pbr.metallicRoughnessPngBase64)
    : null;
  const nDec = tex.pbr?.normalPngBase64 ? decodePngBase64Rgba(tex.pbr.normalPngBase64) : null;
  return {
    tex,
    base: baseBytes,
    ...(mrDec
      ? { mr: resampleRgba(mrDec.rgba, mrDec.width, mrDec.height, tex.width, tex.height) }
      : {}),
    ...(nDec
      ? { normal: resampleRgba(nDec.rgba, nDec.width, nDec.height, tex.width, tex.height) }
      : {}),
    masked: planeTextureIds.has(tex.id),
  };
};

/** Groups textures whose serialized material policy is identical (the bucket material's source). */
const renderStateBucketKey = (tex: TextureAsset): string => {
  const p = resolveMaterialPolicy(tex, { masked: false, doubleSided: false });
  const nScale = p.unlit ? 1 : p.normalScale;
  return `${tex.sampling}|${tex.renderMode}|${p.unlit ? 'U' : 'L'}|${p.blendMode ?? ''}|${p.alphaMode}|${nScale}`;
};

const pushAtlasPngImage = (
  rgba: Uint8Array,
  width: number,
  height: number,
  label: string,
  samplerIdx: number,
  writer: GltfBinaryWriter,
  images: GltfImage[],
  gltfTextures: GltfTexture[],
): number => {
  const png = encodeCanonicalPng(wrapCanonicalRgba(width, height, rgba));
  const imgIdx =
    images.push({ bufferView: writer.addBufferView(png), mimeType: 'image/png', name: label }) - 1;
  return gltfTextures.push({ sampler: samplerIdx, source: imgIdx, name: label }) - 1;
};

const buildAtlasMaterialsForBucket = (
  entries: readonly ResolvedTexRgba[],
  usage: NodeTextureUsage,
  baseTexIdx: number,
  mrTexIdx: number | undefined,
  normalTexIdx: number | undefined,
  masked: boolean,
  materials: GltfMaterial[],
  materialByTextureId: Map<string, number>,
  singleSidedMaterialByTextureId: Map<string, number>,
): void => {
  const rep = entries[0]!.tex;
  const bySided = new Map<boolean, number>();
  const ensureMat = (doubleSided: boolean): number => {
    const hit = bySided.get(doubleSided);
    if (hit !== undefined) return hit;
    const idx =
      materials.push(
        createGltfMaterial(
          rep,
          baseTexIdx,
          masked,
          doubleSided,
          rep.renderMode === 'emissive',
          undefined,
          `${rep.name}_mega${doubleSided ? '' : '_ss'}`,
          mrTexIdx,
          normalTexIdx,
        ),
      ) - 1;
    bySided.set(doubleSided, idx);
    return idx;
  };
  for (const { tex } of entries) {
    const onPlane = usage.planeTextureIds.has(tex.id);
    const onNonPlane = usage.nonPlaneTextureIds.has(tex.id) || !onPlane;
    const isDouble = tex.renderSides === 'double';
    if (onNonPlane) materialByTextureId.set(tex.id, ensureMat(isDouble));
    else materialByTextureId.set(tex.id, ensureMat(false));
    if (onPlane && isDouble) singleSidedMaterialByTextureId.set(tex.id, ensureMat(false));
  }
};

interface MegaAtlasBucketPack {
  readonly packedTextureIds: ReadonlySet<string>;
  readonly uvRectByTextureId: ReadonlyMap<string, MegaAtlasRect>;
}

const paintBucketEntries = (
  entries: readonly ResolvedTexRgba[],
  layout: PackedAtlasLayout,
  hasMasked: boolean,
  baseRgba: Uint8Array,
  mrRgba: Uint8Array | undefined,
  normRgba: Uint8Array | undefined,
  packedTextureIds: Set<string>,
  uvRectByTextureId: Map<string, MegaAtlasRect>,
): void => {
  const [w, h] = [layout.width, layout.height];
  for (const entry of entries) {
    const p = layout.placements.get(entry.tex.id)!;
    packedTextureIds.add(entry.tex.id);
    uvRectByTextureId.set(entry.tex.id, {
      u0: p.x / w,
      v0: p.y / h,
      uSpan: p.width / w,
      vSpan: p.height / h,
    });
    blitPaddedRgba(
      baseRgba,
      w,
      entry.base,
      p.width,
      p.height,
      p.x,
      p.y,
      ATLAS_PAD_PX,
      hasMasked && !entry.masked,
    );
    if (mrRgba) {
      const r = Math.round((entry.tex.pbr?.roughness ?? 0.88) * 255);
      const m = Math.round((entry.tex.pbr?.metallic ?? 0) * 255);
      blitAtlasAuxChannel(mrRgba, w, entry.mr, p, ATLAS_PAD_PX, [255, r, m, 255]);
    }
    if (normRgba) {
      blitAtlasAuxChannel(normRgba, w, entry.normal, p, ATLAS_PAD_PX, [128, 128, 255, 255]);
    }
  }
};

const emitBucketChannelTextures = (
  label: string,
  w: number,
  h: number,
  samplerIdx: number,
  baseRgba: Uint8Array,
  mrRgba: Uint8Array | undefined,
  normRgba: Uint8Array | undefined,
  writer: GltfBinaryWriter,
  acc: { readonly images: GltfImage[]; readonly gltfTextures: GltfTexture[] },
): { readonly baseTexIdx: number; readonly mrTexIdx?: number; readonly normTexIdx?: number } => ({
  baseTexIdx: pushAtlasPngImage(
    baseRgba,
    w,
    h,
    label,
    samplerIdx,
    writer,
    acc.images,
    acc.gltfTextures,
  ),
  mrTexIdx: mrRgba
    ? pushAtlasPngImage(
        mrRgba,
        w,
        h,
        `${label}_mr`,
        samplerIdx,
        writer,
        acc.images,
        acc.gltfTextures,
      )
    : undefined,
  normTexIdx: normRgba
    ? pushAtlasPngImage(
        normRgba,
        w,
        h,
        `${label}_normal`,
        samplerIdx,
        writer,
        acc.images,
        acc.gltfTextures,
      )
    : undefined,
});

interface BucketAtlasCtx {
  readonly usage: NodeTextureUsage;
  readonly writer: GltfBinaryWriter;
  readonly acc: {
    readonly samplers: GltfSampler[];
    readonly materials: GltfMaterial[];
    readonly images: GltfImage[];
    readonly gltfTextures: GltfTexture[];
  };
  readonly materialByTextureId: Map<string, number>;
  readonly singleSidedMaterialByTextureId: Map<string, number>;
  readonly packedTextureIds: Set<string>;
  readonly uvRectByTextureId: Map<string, MegaAtlasRect>;
}

const hasDifferingScalarPbr = (entries: readonly ResolvedTexRgba[]): boolean => {
  const repR = entries[0]!.tex.pbr?.roughness ?? 0.88;
  const repM = entries[0]!.tex.pbr?.metallic ?? 0;
  return entries.some(
    (e) =>
      Math.abs((e.tex.pbr?.roughness ?? 0.88) - repR) > 1e-4 ||
      Math.abs((e.tex.pbr?.metallic ?? 0) - repM) > 1e-4,
  );
};

const assembleBucketAtlas = (
  entries: readonly ResolvedTexRgba[],
  layout: PackedAtlasLayout,
  bucketSeq: number,
  ctx: BucketAtlasCtx,
): void => {
  const [w, h] = [layout.width, layout.height];
  const hasMasked = entries.some((e) => e.masked);
  const baseRgba = new Uint8Array(w * h * 4);
  const needsMr = entries.some((e) => e.mr !== undefined) || hasDifferingScalarPbr(entries);
  const mrRgba = needsMr ? new Uint8Array(w * h * 4) : undefined;
  const normRgba = entries.some((e) => e.normal !== undefined)
    ? new Uint8Array(w * h * 4)
    : undefined;
  paintBucketEntries(
    entries,
    layout,
    hasMasked,
    baseRgba,
    mrRgba,
    normRgba,
    ctx.packedTextureIds,
    ctx.uvRectByTextureId,
  );
  const samplerIdx = ensureGltfSampler(
    ctx.acc.samplers,
    resolvePackedAtlasFilter(entries[0]!.tex.sampling),
  );
  const texIds = emitBucketChannelTextures(
    `mega_atlas_${bucketSeq}`,
    w,
    h,
    samplerIdx,
    baseRgba,
    mrRgba,
    normRgba,
    ctx.writer,
    ctx.acc,
  );
  buildAtlasMaterialsForBucket(
    entries,
    ctx.usage,
    texIds.baseTexIdx,
    texIds.mrTexIdx,
    texIds.normTexIdx,
    hasMasked,
    ctx.acc.materials,
    ctx.materialByTextureId,
    ctx.singleSidedMaterialByTextureId,
  );
};

const packEntriesWithCapacity = (
  entries: readonly ResolvedTexRgba[],
  seqCounter: { value: number },
  ctx: BucketAtlasCtx,
): void => {
  if (entries.length < 2) return;
  const layout = packShelfAtlas(
    entries.map((e) => ({ id: e.tex.id, width: e.tex.width, height: e.tex.height })),
    { gutterPx: ATLAS_PAD_PX * 2, borderMarginPx: ATLAS_PAD_PX, minDim: 1 },
  );
  if (layout) {
    assembleBucketAtlas(entries, layout, seqCounter.value++, ctx);
    return;
  }
  const mid = Math.floor(entries.length / 2);
  packEntriesWithCapacity(entries.slice(0, mid), seqCounter, ctx);
  packEntriesWithCapacity(entries.slice(mid), seqCounter, ctx);
};

/** Pack multi-texture render-state buckets into padded mega-atlases (BaseColor + MR + Normal). */
export const packModelMegaAtlases = (
  document: ExportAdaptedDocument,
  textures: readonly TextureAsset[],
  usage: NodeTextureUsage,
  writer: GltfBinaryWriter,
  resolvedTextures: ReadonlyMap<AssetId, ResolvedBlob> | undefined,
  acc: BucketAtlasCtx['acc'],
  materialByTextureId: Map<string, number>,
  singleSidedMaterialByTextureId: Map<string, number>,
): MegaAtlasBucketPack => {
  const packedTextureIds = new Set<string>();
  const uvRectByTextureId = new Map<string, MegaAtlasRect>();
  const buckets = new Map<string, ResolvedTexRgba[]>();
  for (const tex of textures) {
    if (
      usage.tiledTextureIds.has(tex.id) ||
      tex.width + ATLAS_PAD_PX * 2 > 4096 ||
      tex.height + ATLAS_PAD_PX * 2 > 4096
    ) {
      continue;
    }
    const resolved = resolveTextureRgba(document, tex, usage.planeTextureIds, resolvedTextures);
    if (!resolved) continue;
    const key = renderStateBucketKey(tex);
    const list = buckets.get(key) ?? [];
    list.push(resolved);
    buckets.set(key, list);
  }
  const ctx: BucketAtlasCtx = {
    usage,
    writer,
    acc,
    materialByTextureId,
    singleSidedMaterialByTextureId,
    packedTextureIds,
    uvRectByTextureId,
  };
  const seqCounter = { value: 0 };
  for (const entries of buckets.values()) {
    packEntriesWithCapacity(entries, seqCounter, ctx);
  }
  return { packedTextureIds, uvRectByTextureId };
};
