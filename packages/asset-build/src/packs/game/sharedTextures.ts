import { compareText } from '@ashfox/internal-contracts';
import type { Artifact } from '../../bundle/contract';
import { digest } from '../../shared/digest';
import { compactBufferViews, relativePackUri } from './glbCodec';
import type { PropRewriteTarget } from './worldRewrite';

const rewriteParsedGlbImages = (
  target: PropRewriteTarget,
  sharedByPath: Map<string, Uint8Array>,
): boolean => {
  const { gltf, binChunk } = target;
  if (!gltf.images?.length || !gltf.bufferViews?.length) return false;
  let changed = false;
  gltf.images = gltf.images.map((img) => {
    if (img.bufferView === undefined || img.mimeType !== 'image/png') return img;
    const bv = gltf.bufferViews![img.bufferView];
    if (!bv || (bv.buffer !== undefined && bv.buffer !== 0)) return img;
    const start = bv.byteOffset ?? 0;
    const pngBytes = binChunk.slice(start, start + bv.byteLength);
    const texPath = `textures/${digest(pngBytes).slice(0, 12)}.png`;
    if (!sharedByPath.has(texPath)) sharedByPath.set(texPath, pngBytes);
    changed = true;
    return {
      uri: relativePackUri(target.path, texPath),
      mimeType: 'image/png',
      ...(img.name ? { name: img.name } : {}),
    };
  });
  if (!changed) return false;
  target.binChunk = compactBufferViews(gltf, binChunk);
  target.dirty = true;
  return true;
};

/** In-memory texture deduplication pass over pre-parsed GLB targets. */
export const deduplicateParsedGlbTextures = (
  targets: readonly PropRewriteTarget[],
  enabled = true,
): readonly Artifact[] => {
  if (!enabled || targets.length < 2) return [];
  const sharedByPath = new Map<string, Uint8Array>();
  for (const target of targets) rewriteParsedGlbImages(target, sharedByPath);
  return [...sharedByPath.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([path, bytes]) => ({ path, bytes }));
};
