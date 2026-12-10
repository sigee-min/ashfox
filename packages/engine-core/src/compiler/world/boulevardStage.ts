import type { WorldSourceUnit } from '../../project/world/contract';
import type { VillageTerrainEnv } from './village';
import { planBoulevard, type BoulevardSection } from './village/boulevard/plan';
import type { PlannedVillage } from './village/contract';
import { buildVillageFootprintMask } from './village/padSeal';
import { stampBoulevardPaving } from './village/boulevardPaving';

const buildWorldBuildingsMask = (
  planned: ReadonlyMap<string, PlannedVillage>,
  env: VillageTerrainEnv,
): Uint8Array => {
  const mask = new Uint8Array(env.gridSize * env.gridSize);
  for (const village of planned.values()) {
    const vMask = buildVillageFootprintMask(village, env);
    for (let i = 0; i < mask.length; i += 1) {
      if (vMask[i]) mask[i] = 1;
    }
  }
  return mask;
};

export const compileBoulevards = (
  source: WorldSourceUnit,
  env: VillageTerrainEnv,
  planned: ReadonlyMap<string, PlannedVillage>,
): readonly BoulevardSection[] => {
  if (source.boulevards.length === 0) return [];
  const buildingsMask = buildWorldBuildingsMask(planned, env);
  return source.boulevards.map((spec, idx) => {
    const section = planBoulevard(spec, env, source.terrain.seed + idx);
    stampBoulevardPaving(section, env, buildingsMask);
    return section;
  });
};
