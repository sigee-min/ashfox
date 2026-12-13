import type { PlannedVillage, Xz } from './contract';

const RING_NUDGES = [0, 0.15, -0.15, 0.3, -0.3, 0.45, -0.45, 0.6, -0.6] as const;

/** Visit radii in caller order and try each slot's center before alternating sides. */
export const plazaRing = <T>(
  plan: Pick<PlannedVillage, 'mainAxisDeg' | 'plazaCenter'>,
  slot: number,
  slots: number,
  radii: readonly number[],
  project: (at: Xz) => T,
): readonly T[] => {
  const base = (plan.mainAxisDeg * Math.PI) / 180 + Math.PI / 4;
  const angle = base + (slot / slots) * Math.PI * 2;
  const [x, z] = plan.plazaCenter;
  const candidates: T[] = [];
  for (const radius of radii) {
    for (const nudge of RING_NUDGES) {
      const a = angle + nudge;
      candidates.push(project([x + Math.sin(a) * radius, z + Math.cos(a) * radius]));
    }
  }
  return candidates;
};
