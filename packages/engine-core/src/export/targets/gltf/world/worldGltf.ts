import {
  createWetShelterSampler,
  type WetShelterChunk,
} from '../../../../../../../packages/library/sdk/spec/wetness';
import { chunkLodSteps } from './worldBorder';
import { collectChunkOverhangColliders } from './worldMesh';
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

const encodeChunkSubBin = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): { readonly subRes: number; readonly spanCount: number; readonly bytes: Uint8Array } | null => {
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
  const spans: {
    cellIdx: number;
    flags: number;
    skyAccess: number;
    floorY: number;
    ceilingY: number;
  }[] = [];
  for (let lz = 0; lz < subRes; lz += 1) {
    const wz = originZ + (lz + 0.5) * step;
    for (let lx = 0; lx < subRes; lx += 1) {
      const wx = originX + (lx + 0.5) * step;
      const cuts = collectMergedCaveAndBasementIntervals(product, wx, wz, 1);
      if (!cuts.length) continue;
      const flags = sub.subFlagsAt(wx, wz);
      for (const [floorY, ceilingY] of cuts) {
        if (ceilingY - floorY < 1.8) continue;
        spans.push({
          cellIdx: lz * subRes + lx,
          flags,
          skyAccess: computePointSkyAccess(product, wx, floorY + 0.5, wz, true),
          floorY,
          ceilingY,
        });
      }
    }
  }
  if (!spans.length) return null;
  const bytes = new Uint8Array(12 + spans.length * 12);
  const view = new DataView(bytes.buffer);
  bytes.set([65, 83, 85, 66], 0);
  view.setUint16(4, 1, true);
  view.setUint16(6, subRes, true);
  view.setUint32(8, spans.length, true);
  for (let i = 0; i < spans.length; i += 1) {
    const sp = spans[i]!;
    const off = 12 + i * 12;
    view.setUint16(off, sp.cellIdx, true);
    view.setUint8(off + 2, sp.flags);
    view.setUint8(off + 3, Math.round(sp.skyAccess * 255));
    view.setFloat32(off + 4, sp.floorY, true);
    view.setFloat32(off + 8, sp.ceilingY, true);
  }
  return { subRes, spanCount: spans.length, bytes };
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
  readonly metaPath: string;
  readonly metaJson: string;
  readonly meta: WorldChunkMeta;
  /** Shipped terrain-primitive vertex count of each LOD (finest first), for budget gates. */
  readonly lodVertices: readonly [number, number, number];
  readonly terrainSeal: ChunkTerrainSeal;
}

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

/** Decode only the ASUB fields needed for the shared roof query, from the very bytes shipped. */
const shelterSubData = (sub: ReturnType<typeof encodeChunkSubBin>): WetShelterChunk['subData'] => {
  if (!sub) return undefined;
  const byCell = new Map<number, { floorY: number; ceilingY: number }[]>();
  const view = new DataView(sub.bytes.buffer, sub.bytes.byteOffset, sub.bytes.byteLength);
  for (let i = 0; i < sub.spanCount; i++) {
    const off = 12 + i * 12;
    const cell = view.getUint16(off, true);
    const spans = byCell.get(cell) ?? [];
    spans.push({
      floorY: view.getFloat32(off + 4, true),
      ceilingY: view.getFloat32(off + 8, true),
    });
    byCell.set(cell, spans);
  }
  return { subRes: sub.subRes, byCell };
};

const buildShelter = (
  product: WorldProduct,
  cx: number,
  cz: number,
  x: number,
  z: number,
  props: ReturnType<typeof collectChunkProps>,
) => {
  const hf = product.heightfield;
  const colliders = buildChunkBoxColliders(
    product,
    x,
    z,
    props.allProps,
    collectChunkOverhangColliders(product, x, z, chunkLodSteps(hf)[0]),
  );
  const subRaw = encodeChunkSubBin(product, x, z);
  const subData = shelterSubData(subRaw);
  const chunk: WetShelterChunk = {
    cx,
    cz,
    boxColliders: colliders,
    ...(subData ? { subData } : {}),
  };
  return { colliders, subRaw, chunk };
};

interface PreparedChunk {
  readonly originX: number;
  readonly originZ: number;
  readonly props: ReturnType<typeof collectChunkProps>;
  readonly shelter: ReturnType<typeof buildShelter>;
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
  const shelter = buildShelter(product, cx, cz, originX, originZ, props);
  const prepared: PreparedChunk = { originX, originZ, props, shelter };
  cache.set(key, prepared);
  return prepared;
};

const scatterSampler = (product: WorldProduct, cache: Map<string, PreparedChunk>) => {
  const hf = product.heightfield;
  return createWetShelterSampler(hf, (cx, cz) => {
    if (cx < 0 || cz < 0 || cx >= hf.chunksPerAxis || cz >= hf.chunksPerAxis) return undefined;
    return prepareChunk(product, cx, cz, cache).shelter.chunk;
  });
};

const buildSubMetaArtifact = (
  product: WorldProduct,
  cx: number,
  cz: number,
  originX: number,
  originZ: number,
  built: ReturnType<typeof prepareSingleChunkGlb>,
  props: ReturnType<typeof collectChunkProps>,
  hBin: ReturnType<typeof encodeChunkHeightBin>,
  nav: ReturnType<typeof encodeChunkNavBin>,
  shelter: ReturnType<typeof buildShelter>,
): WorldChunkDraft => {
  const { colliders, subRaw } = shelter;
  const subPath = worldChunkFile(cx, cz, 'sub');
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
  const { originX, originZ, props, shelter } = prepareChunk(product, cx, cz, prepCache);
  const hBin = encodeChunkHeightBin(product, originX, originZ);
  const nav = encodeChunkNavBin(product, originX, originZ);
  const built = prepareSingleChunkGlb(
    product,
    cx,
    cz,
    originX,
    originZ,
    hBin.min,
    hBin.max,
    props.customProps,
    settings,
    true,
    scatterSampler(product, prepCache),
  );
  return buildSubMetaArtifact(product, cx, cz, originX, originZ, built, props, hBin, nav, shelter);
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
