import type { WorldProduct } from '../../compiler/world/contract';
import { type WorldManifestWire } from '../../export/targets/gltf/world/worldManifest';
import { countDistinctWaterLooks } from '../../export/targets/gltf/world/worldWaterBody';
import { hasTowerProxies } from '../../export/targets/gltf/world/worldTowerProxy';

/** Each water look can have a surface and a cascade draw. */
const HORIZON_DRAWS_PER_WATER_LOOK = 2;

export const horizonDrawBudget = (
  product: WorldProduct,
  manifest: Pick<WorldManifestWire, 'water'>,
): number =>
  1 +
  HORIZON_DRAWS_PER_WATER_LOOK * countDistinctWaterLooks(manifest.water ?? []) +
  (hasTowerProxies(product) ? 1 : 0);
