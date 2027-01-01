import * as model from '../../../../model';
import type { ModelBoundsAnalysis } from './modelLodShell';
import type { GltfPrimitiveData } from '../contract';
import { dot3 } from '../../../../math/vec3';
import { CUBE_FACE_FRAMES } from '../../../../model/scene';
import { type LodMandatory, lod1Allowance } from '../../../../model/compiled';
import type { ModelAabb } from '../../../../model/collider';
import { type Region, texturedGroups, canResize, type Patches } from './lodRig';
import * as regions from './lodRegions';
import { figureContacts, linkingGroups, contactBox, type ProjectedFigure } from './lodContacts';
import { figureMeasure, uncoveredEndpoints, reserveEndpoints } from './lodProjection';
import * as scoring from './lodScore';

const canShareChart = (parts: Region[]) => {
  if (parts.length < 2) return false;
  const { node } = parts[0]!;
  if (node.kind !== 'cube') return false;
  const bounds = regions.envelope(parts);
  const aligned = regions.axes.filter((axis) =>
    parts.every((p) => p.min[axis] === bounds.min[axis] && p.max[axis] === bounds.max[axis]),
  );
  return (
    aligned.length === 2 &&
    parts.every(
      ({ node: other }) =>
        other.kind === 'cube' &&
        other.parentId === node.parentId &&
        model.CUBE_FACE_DIRECTIONS.every(
          (d) =>
            other.faces[d].textureId === node.faces[d].textureId &&
            String(other.faces[d].uv) === String(node.faces[d].uv),
        ),
    )
  );
};
// A straight rigid run can share a chart across unresolved seams. Keep both ends.
const fitChartRuns = (
  scale: number,
  parts: Region[],
  plan: ReturnType<ReturnType<typeof figureMeasure>>,
  worlds: ModelBoundsAnalysis['worlds'],
  measure: ReturnType<typeof figureMeasure>,
  valid: (plan: ReturnType<typeof measure>) => boolean,
) => {
  const strip = parts.filter(
    (p) => p.node.kind === 'cube' && plan.selected.get(p.node.id) === p.node,
  );
  const runs = regions.visibleMasses(scale, strip, 1).filter(canShareChart);
  if (!runs.length) return plan;
  const selected = new Map(plan.selected);
  for (const run of runs) for (const part of run) selected.delete(part.node.id);
  const next = measure(new Map([...selected, ...texturedGroups(runs, worlds)]));
  return next.cost < plan.cost && valid(next) ? next : plan;
};
const wallDirection = ({ normals }: GltfPrimitiveData) => {
  const normal: model.Vec3 = [normals[0]!, normals[1]!, normals[2]!];
  const alignment = (d: model.CubeFaceDirection) => dot3(CUBE_FACE_FRAMES[d].normal, normal);
  return model.CUBE_FACE_DIRECTIONS.reduce((a, b) => (alignment(a) > alignment(b) ? a : b));
};
// Parts that may share one fitted box: a rigid island, joined by any chart run across it.
const shareGroups = (
  scale: number,
  ordered: Region[],
  owners: ReadonlySet<string>,
  islands: ReadonlyMap<string, string>,
) => {
  const fitted = new Set(ordered.filter((p) => canFit(p, owners)));
  const shared = new Map(islands);
  for (const run of regions.visibleMasses(scale, [...fitted], 1).filter(canShareChart)) {
    const joined = new Set(run.map((p) => shared.get(p.node.id)));
    const into = shared.get(run[0]!.node.id)!;
    for (const [id, group] of shared) if (joined.has(group)) shared.set(id, into);
  }
  const groups = new Map<string, Region[]>();
  for (const p of ordered) {
    const key = fitted.has(p) ? shared.get(p.node.id)! : p.node.id;
    const group = groups.get(key);
    if (group) group.push(p);
    else groups.set(key, [p]);
  }
  return groups;
};
// Count paint, sole endpoints and essential links once per possible fitted box.
const mandatoryGeometry = (
  scale: number,
  ordered: Region[],
  owners: ReadonlySet<string>,
  islands: ReadonlyMap<string, string>,
  source: ReturnType<ReturnType<typeof figureMeasure>>,
  contacts: ReturnType<typeof figureContacts>,
  measure: ReturnType<typeof figureMeasure>,
  worlds: ModelBoundsAnalysis['worlds'],
): LodMandatory => {
  const groups = shareGroups(scale, ordered, owners, islands);
  const sole = new Set(uncoveredEndpoints(new Set(owners), source).values());
  // Every box a merge could fit a group to: all its parts, in each part's own frame.
  const widest = new Map(
    [...groups].map(([key, group]) => [
      key,
      group.map((lead) =>
        group.length === 1
          ? new Map<string, model.SceneNode>([[lead.node.id, lead.node]])
          : texturedGroups([[lead, ...group.filter((p) => p !== lead)]], worlds),
      ),
    ]),
  );
  // Walls a box keeps when every other group covers as much of it as a merge ever could.
  const boxWalls = (key: string, box: ReadonlyMap<string, model.SceneNode>) => {
    const scene = [...widest].flatMap(([other, boxes]) => (other === key ? [] : [...boxes[0]!]));
    const plan = measure(new Map([...scene, ...box]));
    // A wall clipped down to one triangle costs one.
    const { node, prims, measure: shape } = plan.prepared.find((p) => box.has(p.node.id))!;
    const walls = 2 * new Set(plan.clip(node.id, prims).map(wallDirection)).size;
    return Math.min(walls, shape(plan.clip).triangles);
  };
  const owned = (p: Region) => owners.has(p.node.id) || sole.has(p.node.id);
  // The cheaper of one shared box and the parts kept as they are.
  const cost = (key: string) => {
    const group = groups.get(key)!;
    const alone = (p: Region) => boxWalls(key, new Map([[p.node.id, p.node]]));
    const own = group.filter(owned);
    const apart = own.length
      ? own.reduce((n, p) => n + alone(p), 0)
      : Math.min(...group.map(alone));
    if (group.length === 1) return apart;
    return Math.min(apart, ...widest.get(key)!.map((box) => boxWalls(key, box)));
  };
  const needed = new Set([...groups].flatMap(([key, group]) => (group.some(owned) ? [key] : [])));
  const shapes = new Map(
    [...widest].map(([key, boxes]) => [
      key,
      boxes.map((box) => [...measure(box, true).shapesById.values()][0]!),
    ]),
  );
  const boxes = linkingGroups(groups, shapes, contacts, needed);
  return {
    triangles: [...boxes].reduce((n, key) => n + cost(key), 0),
    boxes: boxes.size,
  };
};
const canFit = ({ node }: Region, owners: ReadonlySet<string>) =>
  !owners.has(node.id) &&
  canResize(node) &&
  model.CUBE_FACE_DIRECTIONS.every((d) => node.faces[d].enabled);
const compactFigure = (
  input: FigureSearch,
  owners: ReadonlySet<string>,
  limit: number,
  keep: Set<string>,
) => {
  const { scale, ordered, islands, surfaces, budget, worlds, measure, covers, valid } = input;
  const canJoin = (a: Region[], b: Region[]) => {
    const first = a[0]!,
      second = b[0]!;
    return (
      islands.get(first.node.id) === islands.get(second.node.id) &&
      canFit(first, owners) &&
      !owners.has(second.node.id) &&
      a.some((p) => b.some((q) => regions.touches(p, q)))
    );
  };
  // Reuse pair scores only while both groups are unchanged.
  const costs = new Map<Region[], Map<Region[], regions.MergeScore>>();
  const score = (a: ModelAabb, b: ModelAabb, left: Region[], right: Region[]) => {
    let row = costs.get(left);
    if (!row) costs.set(left, (row = new Map()));
    const cached = row.get(right);
    if (cached !== undefined) return cached;
    const bounds = regions.envelope([a, b]);
    // Joining flush layers preserves the outline even at a planted support.
    // Defer any fit that widens a support until other changes are exhausted.
    const growth = scoring.outlineGrowth(scale, bounds, [...left, ...right]);
    const shift = Math.max(
      ...regions.axes.map((i) => Math.max(a.min[i] - bounds.min[i], bounds.max[i] - a.max[i])),
    );
    const cost =
      64 * growth +
      256 * scoring.outlineGain(bounds, ordered) * Math.min(1, shift * 16) +
      regions.area(bounds) -
      Math.max(regions.area(a), regions.area(b)) +
      64 * scoring.surfaceLoss(scale, surfaces, left[0]!, bounds, keep);
    const result = { cost, support: bounds.min[1] === floor && growth > 0 };
    row.set(right, result);
    return result;
  };
  const floor = regions.envelope(ordered).min[1];
  const mandatory = ordered.filter((p) => keep.has(p.node.id));
  let groups = mandatory.map((p) => [p]);
  let plan = measure(texturedGroups(groups, worlds));
  // Merge toward the budget, then walk back to the last state that keeps every endpoint and
  // sampled connection. While that tier is over its limit, refuse the merge and go again.
  const refused = new Set<string>();
  const members = (group: Region[]) =>
    group
      .map((p) => p.node.id)
      .sort()
      .join();
  const allow = (a: Region[], b: Region[]) => canJoin(a, b) && !refused.has(members([...a, ...b]));
  for (;;) {
    const trail: { groups: Region[][]; plan: typeof plan }[] = [];
    while (plan.cost > budget) {
      const next = groups.slice();
      if (!regions.mergeContact(next, allow, score)) break;
      trail.push({ groups, plan });
      groups = next;
      plan = measure(texturedGroups(next, worlds));
      if (!covers(plan)) break;
    }
    let lost: Region[] | undefined;
    while (trail.length && !valid(plan)) {
      const state = trail.pop()!;
      lost = groups.find((g) => !state.groups.includes(g));
      ({ groups, plan } = state);
    }
    if (!lost || plan.cost <= limit) break;
    refused.add(members(lost));
  }
  return plan.cost > budget
    ? fitChartRuns(
        scale,
        mandatory.filter((p) => canFit(p, owners)),
        plan,
        worlds,
        measure,
        valid,
      )
    : plan;
};
const coversEndpoints = (source: Uint8Array, selected: Uint8Array) => {
  for (let i = 0; i < source.length; i++) if (source[i] && !selected[i]) return false;
  return true;
};
// Retry omissions by salience after refits, checking occlusion, endpoints and contacts.
const omitInterior = (input: FigureSearch, plan: FigureSearch['source'], limit: number) => {
  const { ordered, owners, surfaces, measure, valid } = input;
  const scores = new Map(ordered.map((p) => [p, scoring.detailPriority(surfaces, p)]));
  for (const p of [...ordered].sort((a, b) => scores.get(a)! - scores.get(b)!)) {
    if (plan.cost <= limit) break;
    const id = p.node.id;
    if (!plan.selected.has(id) || owners.has(id)) continue;
    const selected = new Map(plan.selected);
    selected.delete(id);
    const next = measure(selected);
    // The remaining boxes, as fitted: a merged one covers more than its surviving part.
    const rest = [...next.shapesById.values()].map(contactBox);
    if (next.cost < plan.cost && !scoring.outlineGain(p, rest) && valid(next)) plan = next;
  }
  return plan;
};

interface FigureSearch {
  scale: number;
  ordered: Region[];
  required: Set<string>;
  source: ReturnType<ReturnType<typeof figureMeasure>>;
  surfaces: scoring.FigureSurfaces;
  owners: ReadonlySet<string>;
  islands: ReadonlyMap<string, string>;
  contacts: ReturnType<typeof figureContacts>;
  measure: ReturnType<typeof figureMeasure>;
  covers: (plan: FigureSearch['source']) => boolean;
  valid: (plan: FigureSearch['source']) => boolean;
  budget: number;
  worlds: ModelBoundsAnalysis['worlds'];
}
// The tier for a triangle count to reach by further search; Infinity searches no further.
const figureTier = (input: FigureSearch, reach: number) => {
  const { ordered, required, source, surfaces, owners, scale } = input;
  const { contacts, measure, covers, valid, budget } = input;
  const compact = (keep: Set<string>, fixed = owners) =>
    compactFigure(input, fixed, reach, contacts.reserve(keep));
  let { keep, alternatives } = reserveEndpoints(required, source);
  const fixed = new Set(owners);
  scoring.reserveOutline(scale, ordered, contacts.reserve(keep), surfaces, fixed);
  let plan = compact(keep, fixed);
  // Bound exchanges to one exclusion per discretionary provider.
  for (const skip of [undefined, ...alternatives]) {
    if (plan.cost <= budget && valid(plan)) break;
    const candidate = reserveEndpoints(required, source, skip).keep;
    const next = compact(candidate);
    if ((next.cost <= budget || next.cost < plan.cost) && valid(next)) {
      keep = candidate;
      plan = next;
    }
  }
  const mandatory = plan;
  const extras = ordered
    .filter((p) => !keep.has(p.node.id))
    .map((p) => ({ p, score: scoring.detailPriority(surfaces, p) }));
  for (const { p } of extras.sort((a, b) => b.score - a.score)) {
    if (plan.cost + 2 > budget) break;
    const next = measure(new Map(plan.selected).set(p.node.id, p.node));
    if (next.cost <= budget && covers(next)) plan = next;
  }
  if (!valid(plan)) plan = mandatory;
  return plan.cost > reach ? omitInterior(input, plan, reach) : plan;
};

export const middleFigure = (
  scale: number,
  doc: model.ProjectDocument,
  figure: ProjectedFigure,
  patches: Patches,
  budget: number,
  lod: Parameters<typeof lod1Allowance>[1],
  protectedBones: Set<string>,
  worlds: ModelBoundsAnalysis['worlds'],
) => {
  const owners = new Set(patches.keys());
  const surfaces = scoring.figureSurfaces(doc, figure.parts, patches);
  const { ordered, required, peaks } = regions.figureOutline(
    scale,
    figure.parts,
    owners,
    protectedBones,
  );
  const measure = figureMeasure(doc, worlds, figure);
  const source = measure(new Map(ordered.map((p) => [p.node.id, p.node])), true);
  const contacts = figureContacts(source.shapesById, figure.samples);
  const islands = regions.components(
    contacts.rigid,
    new Set([...source.shapesById.keys()].filter((id) => !owners.has(id))),
  );
  // Read before peaks join the owners: a reserved tip is a preference, not a proof.
  const needed = mandatoryGeometry(
    scale,
    ordered,
    owners,
    islands,
    source,
    contacts,
    measure,
    worlds,
  );
  const limit = lod1Allowance(source.cost, lod, needed);
  const covers = (plan: typeof source) => coversEndpoints(source.covered, plan.covered);
  let accepted: typeof source | undefined;
  const valid = (plan: typeof source) => {
    if (plan === accepted) return true;
    if (!covers(plan) || !contacts.matches(plan.shapesById)) return false;
    accepted = plan;
    return true;
  };
  for (const id of peaks) owners.add(id);
  const input = {
    scale,
    ordered,
    required,
    source,
    surfaces,
    owners,
    islands,
    contacts,
    measure,
    covers,
    valid,
    budget,
    worlds,
  };
  let plan = figureTier(input, Infinity);
  // Another merge or omission counts only when it brings the tier within the limit.
  if (plan.cost > limit) {
    const further = figureTier(input, limit);
    if (further.cost <= limit && valid(further)) plan = further;
  }
  if (valid(plan)) return { ...plan, mandatory: needed };
  throw new Error(
    `Model "${doc.name}" LOD1 cannot preserve sampled connections in ${Math.floor(budget)} triangles.`,
  );
};
