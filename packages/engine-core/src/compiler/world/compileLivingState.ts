import type { WorldClimate } from '../../project/world/contract';
import type { WorldCompileInputs } from './compileCatalogs';
import type {
  WorldProduct,
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledPoi,
  WorldRiver,
  WorldScatterInstance,
  WorldStructureRef,
  WorldWaterfall,
} from './contract';
import type { BoulevardSection } from './village/boulevard/contract';
import type { ShoreMasks } from './village/shorePaths';
import type { WorldWalkContext } from './walkability';
import { collectStructureLighting, compileLivingWorldState } from './worldState';

interface WorldLivingLayout extends Pick<WorldProduct, 'fixtures'> {
  readonly settlements: WorldWalkContext['settlements'];
  readonly boulevards: readonly BoulevardSection[];
  readonly feat: {
    readonly bridges: WorldWalkContext['bridges'];
    readonly pois: readonly WorldCompiledPoi[];
    readonly landmarks: readonly WorldCompiledLandmark[];
    readonly waterfalls: readonly WorldWaterfall[];
    readonly caves: readonly WorldCompiledCave[];
  };
  readonly civil: {
    readonly civilBlocks: WorldWalkContext['civilBlocks'];
  };
  readonly scatters: readonly WorldScatterInstance[];
  readonly hydro: ShoreMasks & {
    readonly rivers: readonly WorldRiver[];
  };
}

interface WorldLivingPlayLayer {
  readonly presentClimates: ReadonlySet<WorldClimate>;
  readonly heightfield: WorldWalkContext['heightfield'];
}

/** Compiles world living state and declarative ambience from compiled world layout layers. */
export const compileWorldLivingState = (
  {
    look,
    ambient,
    ambience,
    civilProfiles,
  }: Pick<WorldCompileInputs, 'look' | 'ambient' | 'ambience' | 'civilProfiles'>,
  { fixtures, settlements, boulevards, feat, civil, scatters, hydro }: WorldLivingLayout,
  { heightfield, presentClimates }: WorldLivingPlayLayer,
  structures: Readonly<Record<string, WorldStructureRef>> | undefined,
): ReturnType<typeof compileLivingWorldState> =>
  compileLivingWorldState(
    look,
    ambient,
    ambience,
    {
      fixtures,
      heightfield,
      settlements,
      bridges: feat.bridges,
      civilBlocks: civil.civilBlocks,
    },
    feat.pois,
    feat.landmarks,
    scatters,
    {
      presentClimates,
      flockModels: civilProfiles.themes.flockModels,
      rivers: hydro.rivers,
      waterfalls: feat.waterfalls,
      shoreMasks: hydro,
      boulevards,
      steadyLights: boulevards.length > 0 && civilProfiles.themes.boulevard.features.steady_lights,
    },
    feat.caves,
    collectStructureLighting(settlements, structures),
  );
