import type { Phase2ProducerFactoryContext, Phase2ProducerRuntime } from './frameBindings';
import { createThreeVoxelGiPass } from '../voxelGi';
import { SunVisibilityPass, registerWorldSunVisibilityPass } from '../sunVisibility';
import { ThreeWaterSnapshotPool } from '../depthSurface';

/** Canonical build-time inventory of present Phase 2 producers. */
const LOOK_PHASE2_PRODUCER_IDS: readonly string[] = Object.freeze([
  'voxelGi',
  'sunVisibility',
  'depthSurface',
]);

/** Creates runtime instances for every registered Phase 2 producer. */
function createPhase2Producers(ctx: Phase2ProducerFactoryContext): Phase2ProducerRuntime {
  const makeVoxelGi = (tier: Phase2ProducerFactoryContext['tier']) => {
    if (!ctx.renderer || tier === 'mobile') return undefined;
    const pass = createThreeVoxelGiPass(ctx.renderer, tier);
    pass.warmup();
    ctx.registerVoxelGi?.(pass);
    return pass;
  };
  let activeVoxelGi = makeVoxelGi(ctx.tier);
  const makeSunVisibility = (tier: Phase2ProducerFactoryContext['tier']) => {
    const pass = new SunVisibilityPass(tier);
    pass.attachToGroup(ctx.root);
    registerWorldSunVisibilityPass(ctx.root, pass);
    return pass;
  };
  let activeSunVisibility = makeSunVisibility(ctx.sunTier ?? ctx.tier);
  const depthSurface = new ThreeWaterSnapshotPool();
  let disposed = false;
  return {
    ids: LOOK_PHASE2_PRODUCER_IDS,
    get voxelGi() {
      return activeVoxelGi;
    },
    replaceVoxelGi(tier: Phase2ProducerFactoryContext['tier']) {
      if (activeVoxelGi) {
        ctx.clearVoxelGi?.(activeVoxelGi);
        activeVoxelGi.dispose();
      }
      activeVoxelGi = makeVoxelGi(tier);
      return activeVoxelGi;
    },
    get sunVisibility() {
      return activeSunVisibility;
    },
    replaceSunVisibility(tier: Phase2ProducerFactoryContext['tier']) {
      activeSunVisibility.dispose();
      activeSunVisibility = makeSunVisibility(tier);
      return activeSunVisibility;
    },
    depthSurface,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (activeVoxelGi) {
        ctx.clearVoxelGi?.(activeVoxelGi);
        activeVoxelGi.dispose();
        activeVoxelGi = undefined;
      }
      activeSunVisibility.dispose();
      depthSurface.dispose();
    },
  };
}

export { createPhase2Producers };
