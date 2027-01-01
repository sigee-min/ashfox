import {
  type ModelBoundsAnalysis,
  computeModelBoundsAndPartSizes,
  MODEL_LOD_DISTANCES,
  collectLodTextures,
  filterLodAnims,
  retainedDetails,
  type ModelLod2Mesh,
  lodGeometryOptions,
} from './modelLodShell';
import { type ProjectDocument, type SceneNode, collectAnimatedNodeIds } from '../../../../model';
import { MODEL_LOD, type ModelBudget } from '../../../../model/compiled';
import { findDrivingJointId } from '../mesh/transform';
import { compileOpaqueCubeFaceOcclusion } from '../../../occlusion/cube';
import * as rig from './lodRig';
import * as region from './lodRegions';
import type { Projection, ProjectedFigure } from './lodContacts';
import { type FarGroup, type Lod2Ctx, appendFar } from './lodSurfaces';
import { interiorProviders } from './lodScore';
import { middleFigure } from './lodMiddle';
import { figureFaces } from './lodWalls';
import { middleVehicle, type Exterior, exterior, solidParts, rigidOutline } from './lodSolids';

export interface LodAnalysis extends ModelBoundsAnalysis {
  patches: rig.Patches;
  animated: ReadonlySet<string>;
  regions: ReturnType<typeof region.figureRegions>;
  details: rig.Detail[];
  anchors: ReadonlyMap<string, string>;
}
// Only keyed transforms and live controls split frames. Keep reaction targets addressable.
const motionFrame = (doc: ProjectDocument, id: string, animated: ReadonlySet<string>) => {
  for (
    let n: SceneNode | undefined = doc.scene.nodes[id];
    n;
    n = n.parentId ? doc.scene.nodes[n.parentId] : undefined
  ) {
    if (animated.has(n.id)) return n.id;
    if (n.kind === 'bone' && (n.aimWeight || n.lookWeight || n.limb === 'arm')) return n.id;
  }
  return '';
};
export const analyzeModelLod = (doc: ProjectDocument, lod: typeof MODEL_LOD): LodAnalysis => {
  const bounds = computeModelBoundsAndPartSizes(doc);
  const animated = collectAnimatedNodeIds(doc, true);
  const regions = region.figureRegions(doc, bounds, lod, animated);
  const details: rig.Detail[] = [];
  const anchors = new Map<string, string>();
  const analysis = {
    ...bounds,
    animated,
    regions,
    details,
    anchors,
    patches: rig.paintedParts(doc),
  };
  if (regions || doc.states) return analysis;
  for (const p of bounds.parts.values()) {
    const node = doc.scene.nodes[p.id]!;
    if (!rig.isLodPart(node) || (p.restHidden && !animated.size)) continue;
    const binding = animated.size ? findDrivingJointId(doc, node, animated) : '';
    if (binding === null) throw new Error('Missing mesh driver for ' + node.id);
    const driver = binding && motionFrame(doc, binding, animated);
    details.push({ ...(p.surface ?? p.box), node, driver, binding });
    // A whole joint may fall below the model-wide volume threshold.
    if (binding && p.triCount) {
      const id = anchors.get(driver);
      if (!id || p.volume > bounds.parts.get(id)!.volume) anchors.set(driver, p.id);
    }
  }
  if (anchors.size === 1) anchors.delete('');
  return analysis;
};
// At the reference camera, a voxel protrusion subtending a pixel is visible.
export const pixelsPerMeter = (tier: 1 | 2) =>
  360 / Math.tan((52 * Math.PI) / 360) / MODEL_LOD_DISTANCES[tier];
/** Reserve the surfaces addressed by paint tracks before spending the remaining triangle budget. */
const texturedParts = (
  document: ProjectDocument,
  analysis: LodAnalysis,
  protectedBones: Set<string>,
  lod: typeof MODEL_LOD | ModelBudget,
  projection: Projection | undefined,
) => {
  const owners = new Set(analysis.patches.keys());
  const budget = analysis.lod0TriCount * lod.targetLod1Ratio;
  if (region.isVehicle(lod))
    return {
      selected: middleVehicle(pixelsPerMeter(2), document, analysis, owners, budget, projection!),
      clip: undefined,
      mandatory: undefined,
    };
  if (analysis.regions)
    return middleFigure(
      pixelsPerMeter(1),
      document,
      { parts: analysis.regions.parts, ...projection! },
      analysis.patches,
      budget,
      'maxLod1Ratio' in lod ? lod : { maxLod1Ratio: lod.targetLod1Ratio },
      protectedBones,
      analysis.worlds,
    );
  const kept = detailSelection(analysis, budget, owners);
  return {
    selected: new Map([...kept].map((id) => [id, document.scene.nodes[id]!])),
    clip: undefined,
    mandatory: undefined,
  };
};
/** Produces a simplified LOD1 ProjectDocument by pruning small parts and flattening leaf bones. */
export const buildModelLod1Document = (
  document: ProjectDocument,
  lod: typeof MODEL_LOD | ModelBudget,
  analysis: LodAnalysis,
  projection: Projection | undefined,
) => {
  const vis = analysis.visibleNodeIds;
  const protectedBones = rig.collectProtectedBones(document, analysis.animated);
  if (analysis.anchors.size)
    for (const p of analysis.details) if (p.binding) protectedBones.add(p.binding);
  const { selected, clip, mandatory } = texturedParts(
    document,
    analysis,
    protectedBones,
    lod,
    projection,
  );
  const kept = new Set(selected.keys());
  const flat = region.isVehicle(lod)
    ? new Map<string, string>()
    : rig.pickFlatBones(document.scene.nodes, vis, kept, analysis, protectedBones);
  const nodes: Record<string, SceneNode> = {};
  for (const node of Object.values(document.scene.nodes)) {
    const out = vis.has(node.id) ? rig.remapNode(selected.get(node.id) ?? node, kept, flat) : null;
    if (out) nodes[node.id] = out;
  }
  return {
    clip,
    mandatory,
    document: {
      ...document,
      scene: {
        roots: document.scene.roots.filter((id) => Boolean(nodes[id])),
        nodes,
      },
      textures: collectLodTextures(document, nodes),
      animations: filterLodAnims(document, nodes),
    },
  };
};
function* farFigure(
  doc: ProjectDocument,
  figure: ProjectedFigure,
  budget: number,
  posed: boolean,
  worlds: ModelBoundsAnalysis['worlds'],
) {
  const { parts } = figure;
  // Preserve the first resolution that fits the shared target. Only consider
  // costlier outlines if the compact ones cannot cover the sampled poses.
  const expanded: {
    plan: ReturnType<typeof figureFaces>;
    triangles: number;
  }[] = [];
  let smallest: (typeof expanded)[number] | undefined;
  for (const reach of [0, ...region.reaches]) {
    const groups = region.figureGroups(pixelsPerMeter(2), parts, 2, reach);
    // Without sampled validation, a reach can only fit a real subpixel bridge.
    if (reach && !posed && groups.every((g) => region.connectedGroups(g.parts).length === 1))
      continue;
    groups.sort((a, b) => Number(a.tip) - Number(b.tip));
    // Even identical islands can change their wall count, plane thickness
    // or joint bindings. Let the decoded pose check decide each fit.
    const plan = figureFaces(
      pixelsPerMeter(2),
      doc,
      groups,
      budget,
      reach,
      worlds,
      posed ? figure : undefined,
    );
    const triangles = plan.walls.reduce((n, f) => n + 2 * f.length, 0);
    if (!smallest || triangles < smallest.triangles) smallest = { plan, triangles };
    if (triangles > budget) continue;
    if (triangles <= MODEL_LOD.maxLod2Triangles) yield plan;
    else expanded.push({ plan, triangles });
  }
  if (smallest && smallest.triangles > budget) yield smallest.plan;
  for (const candidate of expanded.sort((a, b) => a.triangles - b.triangles)) yield candidate.plan;
}

const detailSelection = (a: LodAnalysis, budget: number, owners?: ReadonlySet<string>) => {
  const parts = new Map(a.parts);
  const required = new Set([...(owners ?? []), ...a.anchors.values()]);
  for (const id of required) {
    budget -= parts.get(id)?.triCount ?? 0;
    parts.delete(id);
  }
  const { kept, omitted } = retainedDetails({ ...a, parts }, budget, !owners && !a.anchors.size);
  // The ranked prefix allows two parts even in a tiny model. Count reserved
  // drivers towards that minimum before spending any remaining triangles.
  const missing = owners
    ? interiorProviders(
        pixelsPerMeter(1),
        [...a.parts.values()].filter((p) => !p.restHidden),
        new Set([...kept, ...required]),
      )
    : [];
  const chosen = new Set(required);
  for (const id of [...missing, ...kept]) {
    if (chosen.has(id)) continue;
    const cost = parts.get(id)!.triCount;
    if (budget < cost && (a.anchors.size || chosen.size >= 2)) continue;
    chosen.add(id);
    budget -= cost;
  }
  if (owners || !omitted.length) return chosen;

  // A pruned connector only joins parts within its own rigid frame.
  for (const group of region.connectedGroups(
    a.details,
    0,
    (p, q) => p.driver === q.driver && region.touches(p, q),
  )) {
    if (group.some((p) => chosen.has(p.node.id))) continue;
    const ids = new Set(group.map((p) => p.node.id));
    const part = omitted.find((p) => ids.has(p.id));
    if (part) chosen.add(part.id);
  }
  return chosen;
};

const farGroups = (
  groups: rig.Detail[][],
  plan: ReturnType<typeof figureFaces> | undefined,
  vehicle: Exterior | undefined,
  analysis: LodAnalysis,
): FarGroup[] => {
  if (plan)
    return plan.groups.map((g, i) => ({
      parts: g.parts,
      binding: g.parts[0]!.binding,
      walls: plan.walls[i]!,
    }));
  // As soon as a contact merge replaces authored geometry with a box,
  // resolve its walls together with neighbouring solids in the same frame.
  const shell =
    vehicle ??
    (groups.some((g) => g.length > 1)
      ? exterior(solidParts(analysis, undefined, groups))
      : undefined);
  if (shell) {
    const { boxes, faces } = shell;
    return boxes.map((b, i) => ({
      parts: b.parts,
      binding: b.driver || b.parts[0]!.binding,
      walls: b.solid ? faces[i]!.walls : undefined,
    }));
  }
  return groups.map((parts) => ({
    parts,
    binding: parts[0]!.binding,
  }));
};
// Try exact geometry, then rigid merges, then separate driver outlines.
function* detailPlans(
  doc: ProjectDocument,
  a: LodAnalysis,
  groups: rig.Detail[][],
  kept: Set<string>,
  budget: number,
) {
  yield undefined;
  while (region.reduceDetails(groups, kept)) yield undefined;
  if (!a.anchors.size) return;
  const parts: rig.Region[] = [];
  for (const group of groups)
    for (const part of group) {
      const joint = doc.scene.nodes[part.driver || part.binding!];
      if (joint?.kind !== 'bone') return;
      parts.push({ ...part, joint, binding: joint.id });
    }
  const outlines = region.figureGroups(pixelsPerMeter(2), parts, 2);
  for (const reach of [0, ...region.reaches])
    yield figureFaces(pixelsPerMeter(2), doc, outlines, budget, reach, a.worlds);
}
/** Supply baked silhouettes in coverage preference order. */
export function* modelLod2Candidates(
  document: ProjectDocument,
  lod: typeof MODEL_LOD,
  a: LodAnalysis,
  projection: Projection | undefined,
): Generator<ModelLod2Mesh | { required: number; budget: number; missing?: string }> {
  const target = Math.min(Math.floor(a.lod0TriCount * lod.targetLod1Ratio), lod.maxLod2Triangles);
  const figure = a.regions && { parts: a.regions.parts, ...projection! };
  const budget = figure && !('enforceLods' in lod) ? target : lod.maxLod2Triangles;
  const vehicle = region.isVehicle(lod)
    ? rigidOutline(pixelsPerMeter(2), solidParts(a), a, projection!, budget)
    : undefined;
  const parts = figure?.parts ?? vehicle?.boxes.flatMap((b) => b.parts);
  const kept = parts ? new Set(parts.map((p) => p.node.id)) : detailSelection(a, target);
  const groups = parts ? [] : a.details.filter((p) => kept.has(p.node.id)).map((p) => [p]);
  const rasters: Lod2Ctx['rasters'] = new Map();
  const colorsCache: Lod2Ctx['colorsCache'] = new Map();
  const plans = figure
    ? farFigure(document, figure, budget, 'enforceLods' in lod, a.worlds)
    : vehicle
      ? [undefined]
      : detailPlans(document, a, groups, kept, budget);
  let excess: { required: number; budget: number; missing?: string } | undefined;
  for (const plan of plans) {
    const opts = lodGeometryOptions(
      compileOpaqueCubeFaceOcclusion(rig.retainedPartsDocument(document, kept)),
    );
    const ctx: Lod2Ctx = {
      doc: document,
      worlds: a.worlds,
      opts,
      rasters,
      colorsCache,
      positions: [],
      normals: [],
      colors: [],
      surfaces: new Map(),
      emission: [],
      paint: [],
      charts: [],
      patches: a.patches,
      indices: [],
    };
    const skin = appendFar(ctx, farGroups(groups, plan, vehicle, a), budget);
    const { positions, normals, colors, indices } = ctx;
    const required = indices.length / 3;
    if (required > budget) {
      excess = { required, budget, missing: ctx.missing };
      continue;
    }
    yield {
      skin,
      positions,
      normals,
      colors,
      indices,
      charts: ctx.charts,
      emission: ctx.emission,
      paint: ctx.paint,
      twoSided: !!plan,
    };
    if (!figure) return;
  }
  if (excess) yield excess;
}
