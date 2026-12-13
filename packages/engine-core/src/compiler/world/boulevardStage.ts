import type { WorldSourceUnit } from '../../project/world/contract';
import type { WorldCompiledSettlement, WorldStructureCatalog } from './contract';
import { compileStreetwalls } from './streetwallStage';
import type { VillageTerrainEnv } from './village';
import { planBoulevard, type BoulevardSection } from './village/boulevard/plan';
import type { PlannedVillage } from './village/contract';
import { buildBuildingMask } from './village/padSeal';
import { stampBoulevardPaving } from './village/boulevardPaving';

/**
 * Plans and paves every boulevard, then lines the ones that declare a `streetwall` with towers
 * (one tower-only settlement per boulevard).
 */
export const compileBoulevards = (
  source: WorldSourceUnit,
  env: VillageTerrainEnv,
  planned: ReadonlyMap<string, PlannedVillage>,
  inputs: { readonly structures: WorldStructureCatalog; readonly file: string },
): {
  readonly boulevards: readonly BoulevardSection[];
  readonly streetwalls: readonly WorldCompiledSettlement[];
} => {
  if (source.boulevards.length === 0) return { boulevards: [], streetwalls: [] };
  const buildingsMask = buildBuildingMask(planned.values(), env);
  const boulevards = source.boulevards.map((spec, idx) => {
    const section = planBoulevard(spec, env, source.terrain.seed + idx, inputs.file);
    stampBoulevardPaving(section, env, buildingsMask);
    return section;
  });
  const streetwalls = compileStreetwalls(source.boulevards, boulevards, {
    env,
    structures: inputs.structures,
    seed: source.terrain.seed,
    file: inputs.file,
  });
  return { boulevards, streetwalls };
};
