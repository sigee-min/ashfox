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
  const parts: PlacementPart[] = [];
  const last = new Map<string, number>();
  for (let i = 0; i < cells.length; i += 4) {
    const voxel = stampCell(plan, i);
    const [x, y, z] = voxel.center;
    if (y < 0) continue;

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

const clipLimbSegmentAboveGround = (
  ax: number,
  ay: number,
  az: number,
  ar: number,
  bx: number,
  by: number,
  bz: number,
  br: number,
): readonly [number, number, number, number, number, number, number, number] | null => {
  if (ay < 0 && by < 0) return null;
  if (ay >= 0 && by >= 0) return [ax, ay, az, ar, bx, by, bz, br];
  const t = -ay / (by - ay);
  const cx = ax + (bx - ax) * t;
  const cz = az + (bz - az) * t;
  const cr = ar + (br - ar) * t;
  return ay < 0 ? [cx, 0, cz, cr, bx, by, bz, br] : [ax, ay, az, ar, cx, 0, cz, cr];
};

const limbSegmentPart = (
  plan: BlockStampPlan,
  isTrunk: boolean,
  scale: number,
  s0: { readonly pos: readonly [number, number, number]; readonly radius: number },
  s1: { readonly pos: readonly [number, number, number]; readonly radius: number },
): PlacementPart | null => {
  const [ax, az] = placeTreeOffset(plan, s0.pos[0], s0.pos[2]);
  const [bx, bz] = placeTreeOffset(plan, s1.pos[0], s1.pos[2]);
  const clipped = clipLimbSegmentAboveGround(
    ax,
    s0.pos[1] * scale + plan.yEmbed,
    az,
    s0.radius * scale,
    bx,
    s1.pos[1] * scale + plan.yEmbed,
    bz,
    s1.radius * scale,
  );
  if (!clipped) return null;
  const [x0, y0, z0, r0, x1, y1, z1, r1] = clipped;
  const r = Math.max(r0, r1);
  const [minY, maxY] = [Math.min(y0, y1), Math.max(y0, y1)];
  const rawSpanX = Math.max(r * 2, Math.abs(x1 - x0) + r * 2);
  const rawSpanZ = Math.max(r * 2, Math.abs(z1 - z0) + r * 2);
  const isGroundTrunk = isTrunk && minY <= 0.05;
  return {
    center: [isGroundTrunk ? 0 : (x0 + x1) * 0.5, minY, isGroundTrunk ? 0 : (z0 + z1) * 0.5],
    footprint: [
      isGroundTrunk ? Math.min(0.9, rawSpanX) : rawSpanX,
      isGroundTrunk ? Math.min(0.9, rawSpanZ) : rawSpanZ,
    ],
    height: Math.max(r * 2, maxY - minY),
  };
};

const pushLimbParts = (
  plan: BlockStampPlan,
  limb: NonNullable<WorldTreeVariant['hierarchy']>['limbs'][number],
  scale: number,
  out: PlacementPart[],
): void => {
  const isTrunk = limb.kind === 'trunk';
  for (let i = 0; i + 1 < limb.samples.length; i += 1) {
    const part = limbSegmentPart(plan, isTrunk, scale, limb.samples[i]!, limb.samples[i + 1]!);
    if (part) out.push(part);
  }
};

const lobePart = (
  plan: BlockStampPlan,
  lobe: NonNullable<WorldTreeVariant['hierarchy']>['lobes'][number],
  scale: number,
): PlacementPart | null => {
  const [wx, wz] = placeTreeOffset(plan, lobe.center[0], lobe.center[2]);
  const cy = lobe.center[1] * scale + plan.yEmbed;
  const rx = Math.max(0.45, lobe.extent[0] - 0.45) * scale;
  const ry = Math.max(0.45, lobe.extent[1] - 0.35) * scale;
  const rz = Math.max(0.45, lobe.extent[2] - 0.45) * scale;
  const y0 = Math.max(0, cy - ry);
  const y1 = cy + ry;
  if (y1 <= y0 + 0.1) return null;
  const span = Math.max(rx, rz) * 2;
  return { center: [wx, y0, wz], footprint: [span, span], height: y1 - y0 };
};

/** Derives continuous placement parts from a tapered `TreeHierarchy` (limbs + crown lobes). */
const hierarchyParts = (plan: BlockStampPlan): PlacementPart[] => {
  const hierarchy = plan.variant.hierarchy!;
  const scale = plan.scale ?? 1;
  const trunkParts: PlacementPart[] = [];
  const otherParts: PlacementPart[] = [];
  for (const limb of hierarchy.limbs) {
    if (limb.kind === 'twig') continue;
    if (limb.kind === 'root' && (limb.samples.at(-1)?.pos[1] ?? 0) < -0.1) continue;
    pushLimbParts(plan, limb, scale, limb.kind === 'trunk' ? trunkParts : otherParts);
  }
  for (const lobe of hierarchy.lobes) {
    const part = lobePart(plan, lobe, scale);
    if (part) otherParts.push(part);
  }
  return [...trunkParts, ...otherParts];
};

const buildStampGeometry = (plan: BlockStampPlan): PlacementGeometry => {
  const scale = plan.scale ?? 1;
  return {
    footprint: [1, 1],
    pivot: [0, 0, 0],
    height: plan.variant.heightM * scale + plan.yEmbed,
    parts: plan.variant.hierarchy ? hierarchyParts(plan) : stampParts(plan),
  };
};

export const stampGeometry = (plan: BlockStampPlan): PlacementGeometry => {
  if (plan.yawRad !== undefined || plan.scale !== undefined) return buildStampGeometry(plan);
  const byTransform = shapes.get(plan.variant) ?? new Map<string, PlacementGeometry>();
  const key = `${plan.rotSteps}:${plan.mirrorX ? 1 : 0}:${plan.yEmbed}`;
  const cached = byTransform.get(key);
  if (cached) return cached;
  const shape = buildStampGeometry(plan);
  byTransform.set(key, shape);
  shapes.set(plan.variant, byTransform);
  return shape;
};
