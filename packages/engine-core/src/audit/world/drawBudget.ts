import type { WorldProduct } from '../../compiler/world/contract';
import type { WorldGltfBundle } from '../../export/targets/gltf/world/worldGltf';
import { hasTowerProxies } from '../../export/targets/gltf/world/worldTowerProxy';

const MAX_CHUNK_DRAW_CALLS = 16;
/** Horizon layers: one opaque terrain draw plus one separate water draw. */
const HORIZON_LAYER_DRAW_CALLS = 2;
/** The merged far-field tower proxy adds one draw only when the world has stacked towers. */
const horizonDrawBudget = (product: WorldProduct): number =>
  HORIZON_LAYER_DRAW_CALLS + (hasTowerProxies(product) ? 1 : 0);

/** Per-chunk LOD0 and horizon draw-call budget gate for a compiled world GLTF bundle. */
export const checkChunkDrawBudget = (
  product: WorldProduct,
  bundle: WorldGltfBundle | undefined,
) => {
  if (!bundle) {
    return {
      maxChunkDrawCalls: 0,
      horizonDrawCalls: 1,
      gate: {
        id: 'chunk_draw_budget' as const,
        passed: true,
        message: 'Chunk draw-call budget not evaluated (no GLTF bundle supplied).',
        targets: [] as readonly string[],
      },
    };
  }
  const horizonBudget = horizonDrawBudget(product);
  let maxChunkDrawCalls = 0;
  const bad: string[] = [];
  for (const c of bundle.chunks) {
    maxChunkDrawCalls = Math.max(maxChunkDrawCalls, c.meta.drawCallsLod0);
    if (c.meta.drawCallsLod0 > MAX_CHUNK_DRAW_CALLS) bad.push(c.glbPath);
  }
  if (bundle.horizonDrawCalls < 1 || bundle.horizonDrawCalls > horizonBudget) {
    bad.push(bundle.horizonGlbPath);
  }
  const message =
    bad.length === 0
      ? `All chunks within <= ${MAX_CHUNK_DRAW_CALLS} LOD0 draw calls (peak ${maxChunkDrawCalls}) and <= ${horizonBudget} horizon draws.`
      : `Draw-call budget exceeded on ${bad.join(', ')}.`;
  return {
    maxChunkDrawCalls,
    horizonDrawCalls: bundle.horizonDrawCalls,
    gate: { id: 'chunk_draw_budget' as const, passed: bad.length === 0, message, targets: bad },
  };
};
