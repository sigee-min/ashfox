import { packWorldSurfaces } from '../../src/export/targets/gltf/world/surfacePacking';
import {
  encodeChunkDraft,
  prepareSingleChunkGlb,
} from '../../src/export/targets/gltf/world/worldChunkGlb';

// Allow fixtures to control props and light baking while retaining the exporter’s surface packing.
export const buildTestChunk = (...args: Parameters<typeof prepareSingleChunkGlb>) => {
  const { draft, drawCallsLod0 } = prepareSingleChunkGlb(...args);
  packWorldSurfaces(args[0], [{ draft }], args[8]);
  return { drawCallsLod0, glbBytes: encodeChunkDraft(draft) };
};
