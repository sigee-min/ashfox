import type * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';

// Only live terrain programs need invalidation. Keep their original atlas bindings
// even when chunk deduplication has already released the source textures.
const worldPomPrograms = new WeakMap<
  THREE.Object3D,
  Map<THREE.Material, (tier: LookQualityTier) => void>
>();

const pomOwners = new WeakMap<
  THREE.Material,
  { root: THREE.Object3D | null; update: (tier: LookQualityTier) => void; release: () => void }
>();

export function refreshPomTier(
  root: THREE.Object3D | null,
  material: THREE.Material,
  tier: LookQualityTier,
): boolean {
  const owner = pomOwners.get(material);
  if (!owner) return false;
  if (owner.root !== root) {
    owner.release();
    return false;
  }
  owner.update(tier);
  return true;
}

export function updateWorldPomQuality(root: THREE.Object3D, tier: LookQualityTier): void {
  worldPomPrograms.get(root)?.forEach((update) => update(tier));
}

export function bindPomTier(
  root: THREE.Object3D | null,
  material: THREE.Material,
  relief: boolean,
  initial: LookQualityTier,
) {
  let quality = LOOK_QUALITY_TIERS[initial];
  let current: LookQualityTier | undefined;
  let tag = '';
  function update(tier: LookQualityTier) {
    if (current === tier) return;
    current = tier;
    quality = LOOK_QUALITY_TIERS[tier];
    const suffix =
      relief && quality.pomSteps ? `|pom:${quality.pomSteps}:${quality.pomShadowSteps}` : '';
    tag = (tier === 'balanced' ? 'terrainArr' : `terrainArr:${tier}`) + suffix;
    material.needsUpdate = true;
  }
  update(initial);
  const programs = root
    ? (worldPomPrograms.get(root) ?? new Map<THREE.Material, typeof update>())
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
  return { tag: () => tag, quality: () => quality };
}
