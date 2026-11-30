import { compareText } from '@ashfox/internal-contracts';
import type { Artifact } from '../../bundle/contract';
import { digest } from '../../shared/digest';
import { compactBufferViews, encodeGlb, parseGlb, relativePackUri } from './glbCodec';

export {
  packSharedWorldPropAtlas,
  type WorldPropAtlasOptions,
  type WorldPropAtlasResult,
  type WorldPropAtlasStats,
} from './worldAtlas';

export interface SharedTextureDedupeResult {
  readonly files: readonly Artifact[];
  readonly sharedTextures: readonly Artifact[];
}

const rewriteGlbImages = (file: Artifact, sharedByPath: Map<string, Uint8Array>): Artifact => {
  const parsed = parseGlb(file.bytes);
  if (!parsed || !parsed.gltf.images?.length || !parsed.gltf.bufferViews?.length) return file;
  const { gltf, binChunk } = parsed;
  let changed = false;
  gltf.images = gltf.images!.map((img) => {
    if (img.bufferView === undefined || img.mimeType !== 'image/png') return img;
    const bv = gltf.bufferViews![img.bufferView];
    if (!bv || (bv.buffer !== undefined && bv.buffer !== 0)) return img;
    const start = bv.byteOffset ?? 0;
    const pngBytes = binChunk.slice(start, start + bv.byteLength);
    const texPath = `textures/${digest(pngBytes).slice(0, 12)}.png`;
    if (!sharedByPath.has(texPath)) sharedByPath.set(texPath, pngBytes);
    changed = true;
    return {
      uri: relativePackUri(file.path, texPath),
      mimeType: 'image/png',
      ...(img.name ? { name: img.name } : {}),
    };
  });
  if (!changed) return file;
  return { path: file.path, bytes: encodeGlb(gltf, compactBufferViews(gltf, binChunk)) };
};

/** Extract and deduplicate embedded PNG textures across multi-asset GLB files. */
export const deduplicateSharedGlbTextures = (
  files: readonly Artifact[],
  enabled = true,
): SharedTextureDedupeResult => {
  if (!enabled || files.filter((f) => f.path.endsWith('.glb')).length < 2)
    return { files, sharedTextures: [] };
  const sharedByPath = new Map<string, Uint8Array>();
  const rewritten = files.map((file) =>
    file.path.endsWith('.glb') ? rewriteGlbImages(file, sharedByPath) : file,
  );
  const sharedTextures = [...sharedByPath.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([path, bytes]) => ({ path, bytes }));
  return { files: rewritten, sharedTextures };
};
