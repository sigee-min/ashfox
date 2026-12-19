import { placeTreeOffset } from './worldTreePlan';
import { type BlockStampPlan } from './treeStamp';
import type { PlacementPart, PlacementGeometry } from './placementShape';
import type { WorldTreeVariant } from './treeVariant';

const shapes = new WeakMap<WorldTreeVariant, Map<string, PlacementGeometry>>();

// The resolver and the GLB stamper use identical one-metre cells for natural block props.
export const stampCell = (plan: BlockStampPlan, i: number): PlacementPart => {
  const { cells } = plan.variant;
  const [x, z] = placeTreeOffset(plan, cells[i]!, cells[i + 2]!);
  return { center: [x, cells[i + 1]! + plan.yEmbed, z], footprint: [1, 1], height: 1 };
};

/** Preserve holes under branches and between stems. Negative root rows are below grade. */
const stampParts = (plan: BlockStampPlan): PlacementPart[] => {
  const { cells } = plan.variant;
  const isTree = 'speciesId' in plan;
  const parts: PlacementPart[] = [];
  const last = new Map<string, number>();
  for (let i = 0; i < cells.length; i += 4) {
    const voxel = stampCell(plan, i);
    const [x, y, z] = voxel.center;
    if (y < 0) continue;
    // Buttress root flares off the trunk axis may meet adjacent higher terrain columns on slopes.
    if (isTree && y === 0 && (x !== 0 || z !== 0)) continue;

    const key = x + ',' + z;
    const index = last.get(key) ?? -1;
    const part = parts[index];
    if (part && part.center[1] + part.height === y)
      parts[index] = { ...part, height: part.height + 1 };
    else {
      last.set(key, parts.length);
      parts.push(voxel);
    }
  }
  return parts;
};

const buildStampGeometry = (plan: BlockStampPlan): PlacementGeometry => ({
  footprint: [1, 1],
  pivot: [0, 0, 0],
  height: plan.variant.heightM + plan.yEmbed,
  parts: stampParts(plan),
});

export const stampGeometry = (plan: BlockStampPlan): PlacementGeometry => {
  const byTransform = shapes.get(plan.variant) ?? new Map<string, PlacementGeometry>();
  const key = `${plan.rotSteps}:${plan.mirrorX ? 1 : 0}:${plan.yEmbed}`;
  const cached = byTransform.get(key);
  if (cached) return cached;
  const shape = buildStampGeometry(plan);
  byTransform.set(key, shape);
  shapes.set(plan.variant, byTransform);
  return shape;
};
