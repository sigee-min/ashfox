import { compareText } from '@ashfox/internal-contracts';
import type { ExportAdaptedDocument } from '../adapter';
import { isSceneNodeEffectivelyVisible } from '../../sceneVisibility';
import type { FindingSink } from '../../validation/contract';

/** Bedrock and GeckoLib geometry carries one UV space bound to one entity
 * texture; per-face texture identity cannot be expressed, so faces sampling
 * more than one texture are rejected instead of silently sharing UVs. */
export const validateSingleTextureSpace = (
  document: ExportAdaptedDocument,
  targetName: string,
  add: FindingSink,
): void => {
  const nodesByTexture = new Map<string, Set<string>>();
  for (const [nodeId, node] of Object.entries(document.scene.nodes)) {
    if (
      (node.kind !== 'cube' && node.kind !== 'plane') ||
      !isSceneNodeEffectivelyVisible(document, nodeId)
    )
      continue;
    for (const face of Object.values(node.faces)) {
      if (!face.enabled || face.textureId === null) continue;
      const ids = nodesByTexture.get(face.textureId) ?? new Set<string>();
      ids.add(nodeId);
      nodesByTexture.set(face.textureId, ids);
    }
  }
  if (nodesByTexture.size <= 1) return;
  const textureIds = [...nodesByTexture.keys()].sort(compareText);
  add({
    code: 'format.unsupported_data',
    severity: 'error',
    message: `${targetName} geometry has one UV space bound to one texture, but visible faces sample ${textureIds.length} textures (${textureIds.join(', ')}).`,
    path: 'scene.nodes',
    assetIds: textureIds,
    entityIds: [...new Set(textureIds.flatMap((id) => [...nodesByTexture.get(id)!]))].sort(
      compareText,
    ),
    fix: 'Pack the surfaces into one texture atlas for Minecraft actor targets.',
  });
};
