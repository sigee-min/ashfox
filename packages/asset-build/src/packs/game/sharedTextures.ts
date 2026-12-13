import { compareText } from '@ashfox/internal-contracts';
import type { Artifact } from '../../bundle/contract';
import { digest } from '../../shared/digest';
import { relativePackUri } from './glbCodec';
import { embeddedPngBytes, rangeKey } from './glbView';
import type { PropRewriteTarget } from './worldRewrite';

const rewriteParsedGlbImages = (
  target: PropRewriteTarget,
  sharedByPath: Map<string, Uint8Array>,
): boolean => {
  const { gltf, binChunk } = target;
  if (!gltf.images?.length || !gltf.bufferViews?.length) return false;
  const paths = new Map<string, string>();
  let changed = false;
  gltf.images = gltf.images.map((img) => {
    const bytes = embeddedPngBytes(img, gltf.bufferViews, binChunk);
    if (!bytes) return img;
    const key = rangeKey(bytes);
    let texPath = paths.get(key);
    if (!texPath) {
      texPath = `textures/${digest(bytes).slice(0, 12)}.png`;
      paths.set(key, texPath);
      if (!sharedByPath.has(texPath)) sharedByPath.set(texPath, new Uint8Array(bytes));
    }
    changed = true;
    return {
      uri: relativePackUri(target.path, texPath),
      mimeType: 'image/png',
      ...(img.name ? { name: img.name } : {}),
    };
  });
  if (!changed) return false;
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
