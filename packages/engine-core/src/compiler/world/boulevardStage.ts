import type { PlacementResolver } from './placement';
import { deepFreeze } from '../../immutable';
import { reserveMeasuredSite } from './dressing/solveSite';
import { worldBlockHash } from '../../math/blockHash';
import { siteItems } from './dressing/selection';
import { streetZone } from '../../../../library/sdk/language/world';
import { failWorldLayout } from '../../project/world/parseSpec';
import {
  indexPoiObstacles,
  createStreetTreeObstacleIndex,
  isStreetTreeAsset,
} from './village/streetTreeObstacles';
import type { WorldCompileInputs } from './compileCatalogs';
import type { WorldCompiledPoi, WorldCompiledRoad } from './contract';
import { streetTreeSiteViolation, markStreetTreeGrateCell } from './village/streetTreeSite';
import type { WorldSourceUnit } from '../../project/world/contract';
import type { WorldCompiledSettlement } from './contract';
import { compileStreetwalls } from './streetwallStage';
import type { VillageTerrainEnv } from './village';
import { furnishSection, planBoulevard, type BoulevardLayout } from './village/boulevard/plan';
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
  inputs: Pick<WorldCompileInputs, 'structures' | 'file' | 'civilProfiles'>,
): {
  readonly boulevards: readonly BoulevardLayout[];
  readonly streetwalls: readonly WorldCompiledSettlement[];
} => {
  if (source.boulevards.length === 0) return { boulevards: [], streetwalls: [] };
  const buildingsMask = buildBuildingMask(planned.values(), env);
  const boulevards = source.boulevards.map((spec) => {
    const section = planBoulevard(spec, env, inputs.civilProfiles.themes.boulevard);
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

type StreetEnvironment = VillageTerrainEnv &
  Pick<WorldCompileInputs['ambient'], 'fixtures' | 'kits' | 'growth'>;

const streetRequest = (
  { kits, theme }: import('./village/boulevard/furniture').BoulevardDressing,
  spec: WorldSourceUnit['boulevards'][number],
  file: string,
) =>
  siteItems(kits, theme.dressing, streetZone, ['boulevard', theme.tag], spec.from, {
    measured: true,
  }).find((r) => r.at === 'grove' && r.role === 'pit') ??
  failWorldLayout(file, spec.span, 'a street tree request', spec.name);

/** All fixtures are fixed before any crown is tested, including on adjacent runs. */
export const furnishBoulevards = (
  sections: readonly BoulevardLayout[],
  source: WorldSourceUnit,
  env: StreetEnvironment,
  resolver: PlacementResolver,
  inputs: WorldCompileInputs,
  layout: {
    pois: readonly WorldCompiledPoi[];
    settlements: readonly WorldCompiledSettlement[];
    roads: readonly WorldCompiledRoad[];
  },
) => {
  if (!sections.length) return { boulevards: [], pois: layout.pois };
  const { fixtures, kits, growth } = env;
  const { file } = inputs;
  const dressing = { fixtures, kits, theme: inputs.civilProfiles.themes.boulevard };
  const seed = source.terrain.seed;
  const planned = sections.map((section, i) =>
    furnishSection(section, source.boulevards[i]!, resolver, seed + i, file, dressing),
  );
  const pois = [
    ...layout.pois,
    ...planned.flatMap((section) => section.furnitureSlots.map((slot) => slot.prop)),
  ];
  const poiViolation = indexPoiObstacles(pois, fixtures, growth);
  const planted = createStreetTreeObstacleIndex(fixtures, growth);
  const site = { ...layout, fixtures, growth, terrain: env, poiViolation };
  const boulevards = planned.map((section, i) => {
    const item = streetRequest(dressing, source.boulevards[i]!, file);
    const { asset } = item;
    const variants = inputs.trees?.[asset];
    const used: (readonly [number, number])[] = [];
    const treePits = section.treePits.map((pit) => {
      const { position } = pit;
      const [x, groundY, z] = position;
      const at = [x, z] as const;
      const skip = (skipped: string) => ({ ...pit, skipped });
      if (!variants?.length || !isStreetTreeAsset(growth, asset))
        return skip('street species unavailable');
      const block = section.crossings.filter((c) => c.station < pit.station).length;
      const treeDesign = variants[worldBlockHash(i, 0, block, seed) % variants.length]!.design;
      const tree = {
        name: section.name + '/' + pit.id,
        asset,
        position,
        facingDeg: 0,
        scale: 1,
        treeDesign,
      };
      const hit = streetTreeSiteViolation(at, { ...site, groundY });
      if (hit) return skip(hit);
      if (planted.hits(tree)) return skip('neighbouring tree crown');
      const reason = reserveMeasuredSite(item, used, tree, resolver, fixtures);
      if (reason) return skip(reason);
      planted.add(tree);
      pois.push(tree);
      markStreetTreeGrateCell(env, at);
      return { ...pit, tree };
    });
    return deepFreeze({ ...section, treePits });
  });
  return { boulevards, pois };
};
