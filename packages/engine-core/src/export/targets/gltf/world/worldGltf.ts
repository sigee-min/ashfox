import type { WorldProduct } from '../../../../compiler/world/contract';
import { encodeChunkNavBin } from '../../../../compiler/world/navGraph';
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
import { buildSingleChunkGlb } from './worldChunkGlb';
import { buildChunkBoxColliders } from './worldColliders';
import { buildWorldHorizonGlb } from './worldHorizon';
import { encodeChunkSubBin } from './worldSubSidecar';
import { chunkLodSteps } from './worldBorder';
import { ensureChunkColumnScratch, type ChunkColumnScratch } from './worldColumns';
import { isInstancedWorldProp } from './worldScatter';
import { chunkStandingProps } from './worldStandingProps';
import { getExactChunkScatters } from './worldTreeIndex';
import { worldChunkFile } from './worldManifest';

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
}

export interface WorldGltfBundle {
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
  const customProps = allProps.filter(isInstancedWorldProp);
  return { scatters, pois, allProps, customProps };
};

const formatWorldChunkArtifact = (
  cx: number,
  cz: number,
  glbBytes: Uint8Array,
  hBin: ReturnType<typeof encodeChunkHeightBin>,
  nav: ReturnType<typeof encodeChunkNavBin>,
  meta: ReturnType<typeof collectChunkMeta>,
  lodVertices: readonly [number, number, number],
  subBin?: { readonly path: string; readonly bytes: Uint8Array },
): WorldChunkArtifact => ({
  cx,
  cz,
  glbPath: worldChunkFile(cx, cz, 'glb'),
  glbBytes,
  heightBinPath: worldChunkFile(cx, cz, 'height'),
  heightBinBytes: hBin.bytes,
  navBinPath: worldChunkFile(cx, cz, 'nav'),
  navBinBytes: nav.bytes,
  ...(subBin ? { subBinPath: subBin.path, subBinBytes: subBin.bytes } : {}),
  metaPath: worldChunkFile(cx, cz, 'meta'),
  metaJson: canonicalJsonString(meta),
  meta,
  lodVertices,
});

const buildSubMetaArtifact = (
  product: WorldProduct,
  cx: number,
  cz: number,
  originX: number,
  originZ: number,
  built: ReturnType<typeof buildSingleChunkGlb>,
  props: ReturnType<typeof collectChunkProps>,
  hBin: ReturnType<typeof encodeChunkHeightBin>,
  nav: ReturnType<typeof encodeChunkNavBin>,
): WorldChunkArtifact => {
  const colliders = buildChunkBoxColliders(
    product,
    originX,
    originZ,
    props.allProps,
    built.overhangColliders,
  );
  const subRaw = encodeChunkSubBin(product, originX, originZ);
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
  return formatWorldChunkArtifact(
    cx,
    cz,
    built.glbBytes,
    hBin,
    nav,
    meta,
    built.lodVertices,
    subRaw ? { path: subPath, bytes: subRaw.bytes } : undefined,
  );
};

/** Compiles one terrain chunk's GLB, height bin, nav bin, and metadata. */
export const buildWorldChunkArtifact = (
  product: WorldProduct,
  cx: number,
  cz: number,
  scratch?: ChunkColumnScratch,
  settings?: AshfoxSettingsOverride,
): WorldChunkArtifact => {
  const hf = product.heightfield;
  const [originX, originZ] = [
    -hf.size * 0.5 + cx * hf.chunkSize,
    -hf.size * 0.5 + cz * hf.chunkSize,
  ];
  const hBin = encodeChunkHeightBin(product, originX, originZ);
  const nav = encodeChunkNavBin(product, originX, originZ);
  const props = collectChunkProps(product, cx, cz, originX, originZ);
  const built = buildSingleChunkGlb(
    product,
    cx,
    cz,
    originX,
    originZ,
    hBin.min,
    hBin.max,
    props.customProps,
    scratch,
    settings,
  );
  return buildSubMetaArtifact(product, cx, cz, originX, originZ, built, props, hBin, nav);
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
  rawChunks: readonly WorldChunkArtifact[],
  prebuiltHorizon?: Uint8Array,
  prebuiltCanopy?: Uint8Array,
  settings?: AshfoxSettingsOverride,
  options?: { readonly partial?: boolean },
): WorldGltfBundle => {
  const chunks = [...rawChunks].sort((a, b) => a.cz - b.cz || a.cx - b.cx);
  // The manifest lists every POI; each must be drawn by exactly one chunk in a full export.
  if (!options?.partial) {
    const chunkPois = chunks.reduce((sum, c) => sum + c.meta.poiCount, 0);
    if (chunkPois !== product.pois.length) {
      throw new Error(
        `World ${product.id}: ${product.pois.length} manifest POIs but ${chunkPois} chunk POIs`,
      );
    }
  }
  const horizonGlbBytes = prebuiltHorizon ?? buildWorldHorizonGlb(product);
  const canopyGlbBytes =
    prebuiltCanopy !== undefined ? prebuiltCanopy : buildDeclaredCanopyGlb(product);
  const textures = buildWorldTerrainTextures(settings, product.floraSprites);
  return {
    chunks,
    horizonGlbPath: 'world_horizon.glb',
    horizonGlbBytes,
    horizonDrawCalls: countGlbPrimitives(horizonGlbBytes),
    textures,
    ...(canopyGlbBytes ? { canopyGlbPath: 'world_canopy.glb', canopyGlbBytes } : {}),
    manifestPath: `${product.id}.world.json`,
    manifestJson: buildWorldManifestJson(
      product,
      chunks.map((c) => c.meta),
      canopyGlbBytes !== undefined,
      textures.map((t) => t.path),
    ),
  };
};

/** Compiles chunked greedy-meshed PBR voxel GLBs, height/nav bins, metadata, and the horizon GLB. */
export const buildWorldGltfBundle = (
  product: WorldProduct,
  settings?: AshfoxSettingsOverride,
): WorldGltfBundle => {
  const hf = product.heightfield;
  const n = Math.max(1, Math.round(hf.chunkSize / chunkLodSteps(hf)[0]!));
  const scratch = ensureChunkColumnScratch(null, n * n);
  const chunks: WorldChunkArtifact[] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1)
      chunks.push(buildWorldChunkArtifact(product, cx, cz, scratch, settings));
  }
  return assembleWorldGltfBundle(product, chunks, undefined, undefined, settings);
};
