import type { PlacementResolver } from './placement';
import { markStreetTreeGrateCell } from './village/streetTreeSite';
import type { WorldSourceUnit } from '../../project/world/contract';
import type { WorldCompiledSettlement } from './contract';
import { compileStreetwalls } from './streetwallStage';
import type { VillageTerrainEnv } from './village';
import { furnishSection, planBoulevard, type BoulevardSection } from './village/boulevard/plan';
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
  inputs: Pick<
    import('./compileCatalogs').WorldCompileInputs,
    'structures' | 'file' | 'civilProfiles'
  >,
): {
  readonly boulevards: readonly BoulevardSection[];
  readonly streetwalls: readonly WorldCompiledSettlement[];
} => {
  if (source.boulevards.length === 0) return { boulevards: [], streetwalls: [] };
  const buildingsMask = buildBuildingMask(planned.values(), env);
  const boulevards = source.boulevards.map((spec, idx) => {
    const section = planBoulevard(
      spec,
      env,
      source.terrain.seed + idx,
      inputs.file,
      inputs.civilProfiles.themes.boulevard,
    );
    stampBoulevardPaving(section, env, buildingsMask);
    return section;
  });
  const streetwalls = compileStreetwalls(source.boulevards, boulevards, {
    env,
    theme: inputs.civilProfiles.themes.boulevard,
    structures: inputs.structures,
    seed: source.terrain.seed,
    file: inputs.file,
  });
  return { boulevards, streetwalls };
};

export const furnishBoulevards = (
  sections: readonly BoulevardSection[],
  source: WorldSourceUnit,
  env: VillageTerrainEnv,
  resolver: PlacementResolver,
  file: string,
) =>
  sections.map((s, i) => {
    const section = furnishSection(
      s,
      source.boulevards[i]!,
      resolver,
      source.terrain.seed + i,
      file,
    );
    for (const {
      position: [x, , z],
    } of section.treePits)
      markStreetTreeGrateCell(env, [x, z]);
    return section;
  });
