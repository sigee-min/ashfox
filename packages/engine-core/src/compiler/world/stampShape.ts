import { placeTreeOffset, type BlockStampPlan } from './worldTreePlan';
import type { PlacementPart, PlacementGeometry } from './placementShape';
import type { WorldTreeVariant } from './treeVariant';

const shapes = new WeakMap<WorldTreeVariant, Map<number, PlacementGeometry>>();

/** Preserve holes under branches and between stems. Negative root rows are below grade. */
const stampParts = (plan: BlockStampPlan): PlacementPart[] => {
  const { cells } = plan.variant;
  const parts: PlacementPart[] = [];
  const last = new Map<string, number>();
  for (let i = 0; i < cells.length; i += 4) {
    const y = cells[i + 1]! + plan.yEmbed;
    if (y < 0) continue;
    const [x, z] = placeTreeOffset(plan, cells[i]!, cells[i + 2]!);
    const key = x + ',' + z;
    const index = last.get(key) ?? -1;
    const part = parts[index];
    if (part && part.center[1] + part.height === y)
      parts[index] = { ...part, height: part.height + 1 };
    else {
      last.set(key, parts.length);
      parts.push({ center: [x, y, z], footprint: [1, 1], height: 1 });
    }
  }
  return parts;
};

export const stampGeometry = (plan: BlockStampPlan): PlacementGeometry => {
  const byTransform = shapes.get(plan.variant) ?? new Map<number, PlacementGeometry>();
  const key = plan.rotSteps + (plan.mirrorX ? 4 : 0) - 8 * plan.yEmbed;
  const cached = byTransform.get(key);
  if (cached) return cached;
  const shape: PlacementGeometry = {
    footprint: [1, 1],
    pivot: [0, 0, 0],
    height: plan.variant.heightM + plan.yEmbed,
    parts: stampParts(plan),
  };
  byTransform.set(key, shape);
  shapes.set(plan.variant, byTransform);
  return shape;
};
