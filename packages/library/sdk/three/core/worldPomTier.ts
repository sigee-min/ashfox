import type * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import { updateAtlasQuality } from './atlasPom';

export interface BindWorldPomOptions {
  readonly sunElevation?: { value: number };
  readonly waterTuning?: WaterTuningSpec;
  readonly quality?: LookQualityTier;
}

type RefreshPom = (options: BindWorldPomOptions) => void;

// Keep live programs even when deduplication already released the source textures.
const worldPomPrograms = new WeakMap<THREE.Object3D, Map<THREE.Material, RefreshPom>>();
const pomOwners = new WeakMap<
  THREE.Material,
  { root: THREE.Object3D | null; update: RefreshPom; release: () => void }
>();

export function refreshPomTier(
  root: THREE.Object3D | null,
  material: THREE.Material,
  options: BindWorldPomOptions = {},
): boolean {
  const owner = pomOwners.get(material);
  if (!owner) return false;
  if (owner.root !== root) {
    owner.release();
    return false;
  }
  owner.update(options);
  return true;
}

export function updateWorldPomQuality(root: THREE.Object3D, quality: LookQualityTier): void {
  const options = { quality };
  worldPomPrograms.get(root)?.forEach((update) => update(options));
  updateAtlasQuality(root, quality);
}

export function bindPomTier(
  root: THREE.Object3D | null,
  material: THREE.Material,
  relief: boolean,
  initial: BindWorldPomOptions = {},
) {
  let tag = '';
  const program = {
    quality: LOOK_QUALITY_TIERS.balanced,
    waterTuning: WORLD_WATER_TUNING,
    sunElevation: { value: 1 },
    tag: () => tag,
  };
  function update(options: BindWorldPomOptions) {
    const tier = options.quality ?? 'balanced';
    const quality = LOOK_QUALITY_TIERS[tier];
    program.quality = quality;
    program.waterTuning = options.waterTuning ?? program.waterTuning;
    program.sunElevation = options.sunElevation ?? program.sunElevation;
    const cutoff = program.waterTuning.pomMidTierMaxM;
    const distance = cutoff === WORLD_WATER_TUNING.pomMidTierMaxM ? '' : '|mid:' + cutoff;
    const suffix =
      relief && quality.pomSteps ? `|pom:${quality.pomSteps}:${quality.pomShadowSteps}` : '';
    const next = (tier === 'balanced' ? 'terrainArr' : `terrainArr:${tier}`) + distance + suffix;
    if (tag === next) return;
    tag = next;
    material.needsUpdate = true;
  }
  update(initial);
  const programs = root
    ? (worldPomPrograms.get(root) ?? new Map<THREE.Material, RefreshPom>())
    : undefined;
  if (root && programs) {
    worldPomPrograms.set(root, programs);
    programs.set(material, update);
  }
  const release = () => {
    programs?.delete(material);
    pomOwners.delete(material);
    material.removeEventListener('dispose', release);
  };
  pomOwners.set(material, { root, update, release });
  material.addEventListener('dispose', release);
  return program;
}
