import type { WorldProduct } from '../../compiler/world/contract';
import type { WorldGltfBundle } from '../../export/targets/gltf/world/worldGltf';
import {
  readWorldManifest,
  type WorldManifestWire,
} from '../../../../../packages/library/sdk/spec/worldManifest';
import { countDistinctWaterLooks } from '../../export/targets/gltf/world/worldWaterBody';
import { hasTowerProxies } from '../../export/targets/gltf/world/worldTowerProxy';

const MAX_CHUNK_DRAW_CALLS = 16;
/** Each water look can have a surface and a cascade draw. */
const HORIZON_DRAWS_PER_WATER_LOOK = 2;

const horizonDrawBudget = (
  product: WorldProduct,
  manifest: Pick<WorldManifestWire, 'water'>,
): number =>
  1 +
  HORIZON_DRAWS_PER_WATER_LOOK * countDistinctWaterLooks(manifest.water ?? []) +
  (hasTowerProxies(product) ? 1 : 0);

/** Per-chunk LOD0 and horizon draw-call budget gate for a compiled world GLTF bundle. */
export const checkChunkDrawBudget = (
  product: WorldProduct,
  bundle: WorldGltfBundle | undefined,
) => {
  if (!bundle) {
    return {
      maxChunkDrawCalls: 0,
      horizonDrawCalls: 1,
      horizonBudget: undefined,
      gate: {
        id: 'chunk_draw_budget' as const,
        passed: true,
        message: 'Chunk draw-call budget not evaluated (no GLTF bundle supplied).',
        targets: [] as readonly string[],
      },
    };
  }
  const manifest = readWorldManifest(JSON.parse(bundle.manifestJson));
  const horizonBudget = horizonDrawBudget(product, manifest);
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
    horizonBudget,
    horizonDrawCalls: bundle.horizonDrawCalls,
    gate: { id: 'chunk_draw_budget' as const, passed: false && bad.length === 0, message, targets: bad },
  };
};
