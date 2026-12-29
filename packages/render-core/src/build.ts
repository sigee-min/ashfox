import type { DirectoryProduct } from '@ashfox/engine-core';

export const projectStructurePayload = (
  { structure, capture }: Extract<DirectoryProduct, { kind: 'structure' }>,
  glb: Uint8Array,
  bakedCutawayY?: number,
) => ({
  id: structure.id,
  size: structure.grid.size,
  stage: capture.stage,
  glb,
  ...(bakedCutawayY !== undefined ? { bakedCutawayY } : {}),
  playableMeta: structure.playableMeta,
  floors: structure.grid.floors,
  rooms: structure.grid.rooms,
});

/** Projects the already-emitted VFX GLB and playback metadata for capture and dev. */
export const projectVfxPayload = (product: Extract<DirectoryProduct, { kind: 'vfx' }>) =>
  ({
    look: product.look,
    glb: product.glb,
    durationSeconds: product.vfx.durationSeconds,
    loop: product.vfx.loop,
    flipbookManifest: product.vfx.flipbookManifest,
  }) as const;
