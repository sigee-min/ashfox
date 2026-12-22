import {
  createWetShelterSampler,
  type WetShelterChunk,
} from '../../../../../../../packages/library/sdk/spec/wetness';
import { chunkLodSteps } from './worldBorder';
import { collectChunkOverhangColliders, finePipeline } from './worldMesh';
import { preparedRegion } from './worldRegionCache';
import { clearMarineField } from './worldWaterHalo';
import { extractChunkRayBricks } from './worldRayGrid';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { encodeChunkNavBin } from '../../../../compiler/world/navGraph';
import { resolveProductWater } from '../../../../compiler/world/waterLook';
import { canonicalJsonString } from '../../../../canonicalJson';
import type { AshfoxSettingsOverride } from '../../../../settings';
import { buildDeclaredCanopyGlb } from './worldCanopy';
import {
  buildWorldManifestJson,
  buildWorldTerrainTextures,
  collectChunkMeta,
  encodeChunkHeightBin,
  type WorldChunkMeta,
  type WorldTextureArtifact,
} from './worldChunk';
import { packWorldSurfaces } from './surfacePacking';
import { prepareSingleChunkGlb, encodeChunkDraft } from './worldChunkGlb';
import type { ChunkTerrainSeal } from './worldSeal';
import { buildChunkBoxColliders } from './worldColliders';
import { buildWorldHorizonGlb } from './worldHorizon';
import { subResolution } from '../../../../project/world/limits';
import { computePointSkyAccess } from './worldSkyLight';
import { collectMergedCaveAndBasementIntervals } from './worldSubCuts';
import { subterraneanIndex } from './worldSubIndex';
import { collectInstancedProps } from './worldScatterBatch';
import { chunkStandingProps, getExactChunkScatters } from './worldTreeIndex';
import { worldChunkFile } from '../../../../../../../packages/library/sdk/spec/worldManifest';
import {
  encodeVoxelGiPayload,
  encodeVoxelRayPayload,
} from '../../../../../../../packages/library/sdk/spec/voxelGi';
import {
  ASUB_WIRE,
  readAsubSubData,
} from '../../../../../../../packages/library/sdk/spec/worldWire';

const encodeChunkSubBin = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): { readonly spanCount: number; readonly bytes: Uint8Array } | null => {
  const { chunkQuads, chunkSize } = product.heightfield;
  const subRes = subResolution(chunkQuads);
  const sub = subterraneanIndex(product);
  if (
    !sub.hasCutsIn({
      minX: originX,
      maxX: originX + chunkSize,
      minZ: originZ,
      maxZ: originZ + chunkSize,
    })
  )
    return null;
  const step = chunkSize / subRes;
  const spans: [number, number, number, number, number][] = [];
  for (let lz = 0; lz < subRes; lz += 1) {
    const wz = originZ + (lz + 0.5) * step;
    for (let lx = 0; lx < subRes; lx += 1) {
      const wx = originX + (lx + 0.5) * step;
      const cuts = collectMergedCaveAndBasementIntervals(product, wx, wz, 1);
      if (!cuts.length) continue;
      const flags = sub.subFlagsAt(wx, wz);
      for (const [floorY, ceilingY] of cuts) {
        if (ceilingY - floorY < 1.8) continue;
        spans.push([
          lz * subRes + lx,
          flags,
          computePointSkyAccess(product, wx, floorY + 0.5, wz, true),
          floorY,
          ceilingY,
        ]);
      }
    }
  }
  if (!spans.length) return null;
  const w = ASUB_WIRE;
  const bytes = new Uint8Array(w.headerBytes + spans.length * w.recordBytes);
  const view = new DataView(bytes.buffer);
  bytes.set(w.magic, 0);
  view.setUint16(w.versionOff, w.version, true);
  view.setUint16(w.subResOff, subRes, true);
  view.setUint32(w.countOff, spans.length, true);
  for (let i = 0; i < spans.length; i += 1) {
    const [cellIdx, flags, skyAccess, floorY, ceilingY] = spans[i]!;
    const off = w.headerBytes + i * w.recordBytes;
    view.setUint16(off + w.cellOff, cellIdx, true);
    view.setUint8(off + w.flagsOff, flags);
    view.setUint8(off + w.skyOff, Math.round(skyAccess * w.skyScale));
    view.setFloat32(off + w.floorOff, floorY, true);
    view.setFloat32(off + w.ceilingOff, ceilingY, true);
  }
  return { spanCount: spans.length, bytes };
};

export interface WorldChunkArtifact {
  readonly cx: number;
  readonly cz: number;
  readonly glbPath: string;
  readonly glbBytes: Uint8Array;
  readonly heightBinPath: string;
  readonly heightBinBytes: Uint8Array;
  readonly navBinPath: string;
  readonly navBinBytes: Uint8Array;
  readonly subBinPath?: string;
  readonly subBinBytes?: Uint8Array;
  readonly giBinPath?: string;
  readonly giBinBytes?: Uint8Array;
  readonly rayBinPath?: string;
  readonly rayBinBytes?: Uint8Array;
  readonly metaPath: string;
  readonly metaJson: string;
  readonly meta: WorldChunkMeta;
  /** Shipped terrain-primitive vertex count of each LOD (finest first), for budget gates. */
  readonly lodVertices: readonly [number, number, number];
  readonly terrainSeal: ChunkTerrainSeal;
}

/** Visits a chunk's binary artifacts (and optional meta JSON) in canonical order, validating GI. */
export const visitWorldChunkArtifacts = (
  chunk: WorldChunkArtifact,
  emit: (path: string, bytes: Uint8Array) => void,
  emitMeta?: (path: string, json: string) => void,
): void => {
  emit(chunk.glbPath, chunk.glbBytes);
  emit(chunk.heightBinPath, chunk.heightBinBytes);
  emit(chunk.navBinPath, chunk.navBinBytes);
  if (emitMeta) emitMeta(chunk.metaPath, chunk.metaJson);
  if (chunk.subBinPath && chunk.subBinBytes) emit(chunk.subBinPath, chunk.subBinBytes);
  if (chunk.giBinPath !== undefined || chunk.giBinBytes !== undefined) {
    if (!chunk.giBinPath || !chunk.giBinBytes)
      throw new Error(`Incomplete world GI sidecar for chunk (${chunk.cx}, ${chunk.cz})`);
    const giPath = worldChunkFile(chunk.cx, chunk.cz, 'gi');
    if (chunk.giBinPath !== giPath)
      throw new Error(
        `Invalid world GI path for chunk (${chunk.cx}, ${chunk.cz}): ${chunk.giBinPath}`,
      );
    emit(giPath, chunk.giBinBytes);
  }
  if (chunk.rayBinPath !== undefined || chunk.rayBinBytes !== undefined) {
    if (!chunk.rayBinPath || !chunk.rayBinBytes)
      throw new Error(`Incomplete world ray sidecar for chunk (${chunk.cx}, ${chunk.cz})`);
    const rayPath = worldChunkFile(chunk.cx, chunk.cz, 'ray');
    if (chunk.rayBinPath !== rayPath)
      throw new Error(
        `Invalid world ray path for chunk (${chunk.cx}, ${chunk.cz}): ${chunk.rayBinPath}`,
      );
    emit(rayPath, chunk.rayBinBytes);
  }
};

export type WorldChunkDraft = Omit<WorldChunkArtifact, 'glbBytes'> & {
  readonly draft: ReturnType<typeof prepareSingleChunkGlb>['draft'];
};

export interface WorldGltfBundle {
  /** Nominal terrain partition size in metres, independent of emitted geometry bounds. */
  readonly surfaceIds: readonly string[];
  readonly chunkSize: number;
  readonly chunks: readonly WorldChunkArtifact[];
  readonly horizonGlbPath: string;
  readonly horizonGlbBytes: Uint8Array;
  readonly horizonDrawCalls: number;
  /** Shared terrain atlas images every chunk GLB references by relative URI. */
  readonly textures: readonly WorldTextureArtifact[];
  readonly canopyGlbPath?: string;
  readonly canopyGlbBytes?: Uint8Array;
  readonly manifestPath: string;
  readonly manifestJson: string;
}

const collectChunkProps = (
  product: WorldProduct,
  cx: number,
  cz: number,
  x0: number,
  z0: number,
) => {
  const scatters = getExactChunkScatters(product, x0, z0);
  const { pois, village } = chunkStandingProps(product, cx, cz);
  const allProps = [...scatters, ...pois, ...village];
  const customProps = collectInstancedProps(product, allProps);
  return { scatters, pois, allProps, customProps };
};

interface PreparedChunk {
  readonly originX: number;
  readonly originZ: number;
  readonly props: ReturnType<typeof collectChunkProps>;
  readonly colliders: ReturnType<typeof buildChunkBoxColliders>;
  readonly subRaw: ReturnType<typeof encodeChunkSubBin>;
  readonly chunk: WetShelterChunk;
}

const prepareChunk = (
  product: WorldProduct,
  cx: number,
  cz: number,
  cache: Map<string, PreparedChunk>,
): PreparedChunk => {
  const key = `${cx}:${cz}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const hf = product.heightfield;
  const originX = -hf.size * 0.5 + cx * hf.chunkSize;
  const originZ = -hf.size * 0.5 + cz * hf.chunkSize;
  const props = collectChunkProps(product, cx, cz, originX, originZ);
  const colliders = buildChunkBoxColliders(
    product,
    originX,
    originZ,
    props.allProps,
    collectChunkOverhangColliders(product, originX, originZ, chunkLodSteps(hf)[0]),
  );
  const subRaw = encodeChunkSubBin(product, originX, originZ);
  const subData = readAsubSubData(subRaw?.bytes, (_c, _f, _s, floorY, ceilingY) => ({
    floorY,
    ceilingY,
  }));
  const chunk: WetShelterChunk = {
    cx,
    cz,
    boxColliders: colliders,
    ...(subData ? { subData } : {}),
  };
  const prepared: PreparedChunk = { originX, originZ, props, colliders, subRaw, chunk };
  cache.set(key, prepared);
  return prepared;
};

const scatterSampler = (product: WorldProduct, cache: Map<string, PreparedChunk>) => {
  const hf = product.heightfield;
  return createWetShelterSampler(hf, (cx, cz) => {
    if (cx < 0 || cz < 0 || cx >= hf.chunksPerAxis || cz >= hf.chunksPerAxis) return undefined;
    return prepareChunk(product, cx, cz, cache).chunk;
  });
};

const buildSubMetaArtifact = (
  product: WorldProduct,
  cx: number,
  cz: number,
  { originX, originZ, props, colliders, subRaw }: PreparedChunk,
  built: ReturnType<typeof prepareSingleChunkGlb>,
  hBin: ReturnType<typeof encodeChunkHeightBin>,
  nav: ReturnType<typeof encodeChunkNavBin>,
): WorldChunkDraft => {
  const subPath = worldChunkFile(cx, cz, 'sub');
  const giPath = worldChunkFile(cx, cz, 'gi');
  const giBytes =
    built.giBricks && built.giBricks.length > 0
      ? encodeVoxelGiPayload(cx, cz, built.giBricks)
      : undefined;
  const step0 = chunkLodSteps(product.heightfield)[0];
  const n0 = Math.max(1, Math.round(product.heightfield.chunkSize / step0));
  const fineVol = preparedRegion(product, finePipeline(product, n0, step0), originX, originZ).vol;
  const rayExport = extractChunkRayBricks(fineVol, product);
  const rayPath = worldChunkFile(cx, cz, 'ray');
  const rayBytes = encodeVoxelRayPayload(
    cx,
    cz,
    rayExport.minBy,
    rayExport.maxBy,
    rayExport.bricks,
  );
  const meta = collectChunkMeta(
    product,
    cx,
    cz,
    originX,
    originZ,
    built.boundsMin,
    built.boundsMax,
    hBin,
    built.drawCallsLod0,
    props.scatters.length,
    props.pois.length,
    nav.navRes,
    colliders,
    subRaw ? { path: subPath, spanCount: subRaw.spanCount } : undefined,
    giBytes ? { path: giPath, brickCount: built.giBricks!.length } : undefined,
    { path: rayPath, brickCount: rayExport.bricks.length },
  );
  return {
    cx,
    cz,
    glbPath: worldChunkFile(cx, cz, 'glb'),
    draft: built.draft,
    heightBinPath: worldChunkFile(cx, cz, 'height'),
    heightBinBytes: hBin.bytes,
    navBinPath: worldChunkFile(cx, cz, 'nav'),
    navBinBytes: nav.bytes,
    ...(subRaw ? { subBinPath: subPath, subBinBytes: subRaw.bytes } : {}),
    ...(giBytes ? { giBinPath: giPath, giBinBytes: giBytes } : {}),
    rayBinPath: rayPath,
    rayBinBytes: rayBytes,
    metaPath: worldChunkFile(cx, cz, 'meta'),
    metaJson: canonicalJsonString(meta),
    meta,
    lodVertices: built.lodVertices,
    terrainSeal: built.terrainSeal,
  };
};

const buildWorldChunkArtifactWithCache = (
  product: WorldProduct,
  cx: number,
  cz: number,
  prepCache: Map<string, PreparedChunk>,
  settings?: AshfoxSettingsOverride,
): WorldChunkDraft => {
  const prepared = prepareChunk(product, cx, cz, prepCache);
  const hBin = encodeChunkHeightBin(product, prepared.originX, prepared.originZ);
  const nav = encodeChunkNavBin(product, prepared.originX, prepared.originZ);
  const built = prepareSingleChunkGlb(
    product,
    cx,
    cz,
    prepared.originX,
    prepared.originZ,
    hBin.min,
    hBin.max,
    prepared.props.customProps,
    settings,
    true,
    scatterSampler(product, prepCache),
  );
  return buildSubMetaArtifact(product, cx, cz, prepared, built, hBin, nav);
};

/** Compiles one terrain chunk's GLB, height bin, nav bin, and metadata. */
export const prepareWorldChunk = (
  product: WorldProduct,
  cx: number,
  cz: number,
  settings?: AshfoxSettingsOverride,
): WorldChunkDraft =>
  buildWorldChunkArtifactWithCache(
    resolveProductWater(product, settings),
    cx,
    cz,
    new Map(),
    settings,
  );

export const buildWorldChunkArtifact = (
  ...args: Parameters<typeof prepareWorldChunk>
): WorldChunkArtifact & { readonly surfaceIds: readonly string[] } => {
  const { draft, ...chunk } = prepareWorldChunk(...args);
  const { ids } = packWorldSurfaces(args[0], [{ draft }], args[3]);
  return { ...chunk, surfaceIds: ids, glbBytes: encodeChunkDraft(draft) };
};

/** Draw calls of a GLB: one per primitive (terrain, and water when it is present). */
const countGlbPrimitives = (glb: Uint8Array): number => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const json = JSON.parse(
    new TextDecoder().decode(glb.subarray(20, 20 + view.getUint32(12, true))),
  ) as { meshes?: { primitives: unknown[] }[] };
  return (json.meshes ?? []).reduce((sum, mesh) => sum + mesh.primitives.length, 0);
};

/** Sorts prebuilt chunks in canonical `(cz, cx)` order and builds horizon, canopy, and manifest. */
export const assembleWorldGltfBundle = (
  product: WorldProduct,
  rawChunks: readonly WorldChunkDraft[],
  prebuiltHorizon?: Uint8Array,
  prebuiltCanopy?: Uint8Array,
  settings?: AshfoxSettingsOverride,
  options?: { readonly partial?: boolean },
): WorldGltfBundle => {
  const resolvedProduct = resolveProductWater(product, settings);
  const drafts = [...rawChunks].sort((a, b) => a.cz - b.cz || a.cx - b.cx);
  // The manifest lists every POI; each must be drawn by exactly one chunk in a full export.
  if (!options?.partial) {
    const chunkPois = drafts.reduce((sum, c) => sum + c.meta.poiCount, 0);
    if (chunkPois !== resolvedProduct.pois.length) {
      throw new Error(
        `World ${resolvedProduct.id}: ${resolvedProduct.pois.length} manifest POIs but ${chunkPois} chunk POIs`,
      );
    }
  }
  const horizonGlbBytes = prebuiltHorizon ?? buildWorldHorizonGlb(resolvedProduct, settings);
  clearMarineField(resolvedProduct);
  const canopyGlbBytes =
    prebuiltCanopy !== undefined ? prebuiltCanopy : buildDeclaredCanopyGlb(resolvedProduct);
  const registry = packWorldSurfaces(resolvedProduct, drafts, settings);
  const chunks = drafts.map(({ draft, ...chunk }) => ({
    ...chunk,
    glbBytes: encodeChunkDraft(draft),
  }));
  const textures = buildWorldTerrainTextures(
    registry,
    settings,
    resolvedProduct.floraSprites,
    resolvedProduct.flora.cells,
  );
  return {
    surfaceIds: registry.ids,
    chunkSize: resolvedProduct.heightfield.chunkSize,
    chunks,
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes,
    horizonDrawCalls: countGlbPrimitives(horizonGlbBytes),
    textures,
    ...(canopyGlbBytes ? { canopyGlbPath: 'world_canopy.glb', canopyGlbBytes } : {}),
    manifestPath: `${resolvedProduct.id}.world.json`,
    manifestJson: buildWorldManifestJson(
      resolvedProduct,
      chunks.map((c) => c.meta),
      canopyGlbBytes !== undefined,
      textures.map((t) => t.path),
      settings,
    ),
  };
};

/** Compiles chunked greedy-meshed PBR voxel GLBs, height/nav bins, metadata, and the horizon GLB. */
export const buildWorldGltfBundle = (
  product: WorldProduct,
  settings?: AshfoxSettingsOverride,
): WorldGltfBundle => {
  const resolvedProduct = resolveProductWater(product, settings);
  const hf = resolvedProduct.heightfield;
  const prepCache = new Map<string, PreparedChunk>();
  const chunks: WorldChunkDraft[] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1)
      chunks.push(buildWorldChunkArtifactWithCache(resolvedProduct, cx, cz, prepCache, settings));
  }
  return assembleWorldGltfBundle(resolvedProduct, chunks, undefined, undefined, settings);
};
