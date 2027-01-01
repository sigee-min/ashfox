import { type ModelAabb, partBounds } from '../../../../model/collider';
import { sub3 } from '../../../../math/vec3';
import type { ProjectDocument, BoneNode } from '../../../../model';
import type { ModelBoundsAnalysis } from './modelLodShell';
import { MODEL_LOD } from '../../../../model/compiled';
import { compareText } from '@ashfox/internal-contracts';
import { type Region, isLodPart, type Detail } from './lodRig';

export const axes = [0, 1, 2] as const;
export const touches = (a: ModelAabb, b: ModelAabb, gap = 0) =>
  axes.every((i) => a.min[i] <= b.max[i] + gap + 1e-7 && a.max[i] >= b.min[i] - gap - 1e-7);
export const envelope = (parts: readonly ModelAabb[]) =>
  partBounds(parts.flatMap((p) => [p.min, p.max]));
export const area = (box: ModelAabb) => {
  const [x, y, z] = sub3(box.max, box.min);
  return x * y + y * z + z * x;
};
// Follow the original skeleton, preserving each independently animated outline.
const figureChain = (
  doc: ProjectDocument,
  joint: BoneNode,
  animated: ReadonlySet<string>,
  posed: boolean,
) => {
  while (!joint.role && joint.parentId && !animated.has(joint.id)) {
    const parent = doc.scene.nodes[joint.parentId];
    if (parent?.kind !== 'bone') break;
    joint = parent;
  }
  let frame = joint;
  // Far walls follow the first keyed frame. LOD1 and coverage use the full chain.
  let binding: string | undefined;
  while (frame.parentId && frame.role !== 'head' && frame.role !== 'hips') {
    if (!frame.limb && animated.has(frame.id)) {
      if (posed) binding ??= frame.id;
      if (frame.role !== 'neck' && frame.role !== 'chest' && frame.role !== 'spine') break;
    }
    const parent = doc.scene.nodes[frame.parentId];
    if (parent?.kind !== 'bone' || parent.limb !== frame.limb) break;
    frame = parent;
  }
  return { joint, driver: frame.id, binding: binding ?? frame.id };
};
export const figureRegions = (
  doc: ProjectDocument,
  analysis: ModelBoundsAnalysis,
  lod: typeof MODEL_LOD,
  animated: ReadonlySet<string>,
) => {
  if (doc.states || isVehicle(lod) || !animated.size) return;
  const anatomy = Object.values(doc.scene.nodes).some(
    (n) => n.kind === 'bone' && (n.locomotion || n.limb || n.role === 'head'),
  );
  if (!anatomy && !('minJoints' in lod)) return;
  const chains = new Map<string, ReturnType<typeof figureChain>>();
  for (const node of Object.values(doc.scene.nodes))
    if (node.kind === 'bone')
      chains.set(node.id, figureChain(doc, node, animated, 'enforceLods' in lod));
  const parts: Region[] = [];
  for (const p of analysis.parts.values()) {
    const node = doc.scene.nodes[p.id]!;
    const chain = node.parentId && chains.get(node.parentId);
    if (!isLodPart(node) || !chain || p.restHidden || !p.triCount || !p.volume) continue;
    parts.push({ ...(p.surface ?? p.box), node, ...chain });
  }
  if (!parts.some((p) => p.joint.limb || p.joint.role === 'head' || animated.has(p.driver))) return;
  return { parts, chains };
};
// Check the candidate's neighbours for disconnected parts, however small.
const separates = (parts: ModelAabb[], candidate: ModelAabb) => {
  const adjacent = parts.filter((p) => p !== candidate && touches(candidate, p));
  if (adjacent.length < 2) return false;
  const remaining = new Set(parts);
  remaining.delete(candidate);
  const queue = [adjacent[0]!];
  remaining.delete(queue[0]!);
  for (const current of queue) {
    if (adjacent.every((p) => !remaining.has(p))) return false;
    for (const p of remaining)
      if (touches(current, p)) {
        queue.push(p);
        remaining.delete(p);
      }
  }
  return true;
};

// Preserve gaps between planted supports even on a single joint.
const planted = (island: Region[], floor: number) => {
  const main = island[0]!;
  if (main.joint.limb || main.min[1] <= floor) return [];
  const feet = connectedGroups(island.filter((p) => p.min[1] < main.min[1])).filter((g) =>
    g.some((p) => p.min[1] === floor),
  );
  return feet.length > 1 ? feet : [];
};
// Limit reach to one pixel and preserve broad gaps even at subpixel widths.
export const reaches = [0.25, 0.5, 1];
export const visibleMasses = (scale: number, parts: Region[], reach: number) => {
  const gap = reach / scale;
  return connectedGroups(parts, gap, (a, b) => {
    if (touches(a, b)) return true;
    if (!reach || a.node.parentId !== b.node.parentId) return false;
    const distance = Math.max(
      ...axes.map((i) => Math.max(a.min[i] - b.max[i], b.min[i] - a.max[i])),
    );
    const span = (p: Region) => Math.max(...sub3(p.max, p.min));
    return distance <= gap && distance * Math.min(span(a), span(b)) * scale * scale < 1;
  });
};
export const figureGroups = (scale: number, parts: Region[], tier: 1 | 2, reach = 0) => {
  const chains = new Map<string, Region[]>();
  for (const part of parts) {
    const driver = tier === 2 ? part.binding : part.driver;
    const list = chains.get(driver) ?? [];
    list.push(part);
    chains.set(driver, list);
  }
  const floor = envelope(parts).min[1];
  const groups = [];
  for (const chain of chains.values()) {
    chain.sort((a, b) => area(b) - area(a) || compareText(a.node.id, b.node.id));
    for (const island of visibleMasses(scale, chain, reach)) {
      const main = island[0]!;
      const crown = island.filter(
        (p) =>
          main.joint.role === 'head' &&
          p.min[1] > (main.min[1] + main.max[1]) / 2 &&
          (p.max[1] - main.max[1]) * scale >= 1,
      );
      const feet = planted(island, floor);
      const neck = island.filter((p) => p.joint.role === 'neck' && p.binding !== p.joint.id);
      const separate =
        tier === 2 &&
        neck.some((p) => (p.max[1] - main.max[1]) * scale >= 1 + reach) &&
        !neck.includes(main);
      const removed = new Set([...crown, ...feet.flat(), ...(separate ? neck : [])]);
      groups.push({
        parts: island.filter((p) => !removed.has(p)),
        tip: false,
        support: main.joint.limb === 'leg',
        // A detached island has no rigid neighbour that can cover a missing wall.
        detached: main !== chain[0],
      });
      if (separate) groups.push({ parts: neck, tip: false, support: false });
      for (const foot of feet) groups.push({ parts: foot, tip: false, support: true });
      for (const horn of visibleMasses(scale, crown, reach))
        groups.push({ parts: horn, tip: true, support: false });
    }
  }
  return groups;
};
export type FigureGroup = ReturnType<typeof figureGroups>[number];
// A plane can be the sole outer wall despite a pixel overlap on its short axis.
export const outerPlane = (owner: Region, axis: number) => {
  const size = sub3(owner.max, owner.min);
  return axes.every((i) => i === axis || size[i] > size[axis]!);
};
const reservePeaks = (parts: Region[], required: Set<string>, peaks: Set<string>) => {
  const bounds = envelope(parts);
  for (const axis of axes)
    for (const side of ['min', 'max'] as const) {
      const edge = parts.filter((p) => p[side][axis] === bounds[side][axis]);
      const pair = edge.length === 2 && !touches(edge[0]!, edge[1]!);
      // Both separated tips contribute. Keep matching upright steps intact.
      const upright =
        pair &&
        area(edge[0]!) === area(edge[1]!) &&
        edge.every((p) => p.max[axis] - p.min[axis] >= Math.max(...sub3(p.max, p.min)));
      for (const p of edge) {
        const size = sub3(p.max, p.min);
        if (upright) peaks.add(p.node.id);
        if (
          (edge.length === 1 && outerPlane(p, axis)) ||
          pair ||
          (area(p) === area(edge[0]!) && axes.every((i) => i === axis || size[i] < size[axis]))
        )
          required.add(p.node.id);
      }
    }
};

export const figureOutline = (
  scale: number,
  regions: Region[],
  owners: ReadonlySet<string>,
  protectedBones: Set<string>,
) => {
  const ordered = regions
    .slice()
    .sort((a, b) => area(b) - area(a) || compareText(a.node.id, b.node.id));
  const required = new Set(owners),
    peaks = new Set<string>();
  const floor = envelope(ordered).min[1];
  for (const { parts } of figureGroups(scale, ordered, 1)) {
    required.add(parts[0]!.node.id);
    reservePeaks(parts, required, peaks);
    for (const p of parts) {
      protectedBones.add(p.joint.id);
      if (p.min[1] === floor) required.add(p.node.id);
    }
  }
  return { ordered, required, peaks };
};

// Compare retained components per pose, including disconnected parts on one joint.
export const components = <T>(links: ReadonlyMap<T, T[]>, kept: ReadonlySet<T>) => {
  const labels = new Map<T, T>();
  for (const id of kept) {
    if (labels.has(id)) continue;
    const queue = [id];
    labels.set(id, id);
    for (const from of queue)
      for (const next of links.get(from) ?? []) {
        if (!kept.has(next) || labels.has(next)) continue;
        labels.set(next, id);
        queue.push(next);
      }
  }
  return labels;
};
export const isVehicle = (lod: typeof MODEL_LOD) => 'kind' in lod && lod.kind === 'vehicle';
// Sweep the longest axis, visiting neighbours in source order.
export function* neighbours<T extends ModelAabb>(
  parts: T[],
  gap: number,
  bridge: (a: T, b: T) => boolean,
) {
  const bounds = envelope(parts);
  const size = sub3(bounds.max, bounds.min);
  const axis = axes.reduce((a, b) => (size[a] >= size[b] ? a : b));
  const order = parts.map((_, i) => i).sort((a, b) => parts[a]!.min[axis] - parts[b]!.min[axis]);
  for (const [k, i] of order.entries()) {
    const a = parts[i]!;
    for (let n = k + 1; n < order.length; n++) {
      const j = order[n]!,
        b = parts[j]!;
      if (b.min[axis] > a.max[axis] + gap + 1e-7) break;
      if (bridge(a, b)) yield [i, j] as const;
    }
  }
}
export const connectedGroups = <T extends ModelAabb>(
  parts: T[],
  gap = 0,
  bridge: (a: T, b: T) => boolean = touches,
) => {
  const edges = new Map(parts.map((_, i): [number, number[]] => [i, []]));
  for (const [i, j] of neighbours(parts, gap, bridge)) {
    edges.get(i)!.push(j);
    edges.get(j)!.push(i);
  }
  for (const adjacent of edges.values()) adjacent.sort((a, b) => a - b);
  const groups = new Map<number, T[]>();
  for (const [i, root] of components(edges, new Set(edges.keys()))) {
    if (i === root) groups.set(root, []);
    groups.get(root)!.push(parts[i]!);
  }
  return [...groups.values()];
};
export interface MergeScore {
  cost: number;
  support: boolean;
}
// Prefer non-foot contacts, then less silhouette growth. Scene order breaks ties.
export const mergeContact = <T extends Detail>(
  groups: T[][],
  allow: (a: T[], b: T[]) => boolean,
  score: (a: ModelAabb, b: ModelAabb, left: T[], right: T[]) => MergeScore,
) => {
  let best: (MergeScore & { into: number; index: number }) | undefined;
  const bounds = groups.map(envelope);
  for (const [i, into] of groups.entries()) {
    for (let j = i + 1; j < groups.length; j++) {
      const other = groups[j]!;
      if (!allow(into, other)) continue;
      const a = bounds[i]!,
        b = bounds[j]!;
      const { cost, support } = score(a, b, into, other);
      if (!Number.isFinite(cost)) continue;

      if (!best || (best.support === support ? cost < best.cost : best.support))
        best = { into: i, index: j, cost, support };
    }
  }
  if (!best) return false;
  groups[best.into] = groups[best.into]!.concat(groups.splice(best.index, 1)[0]!);
  return true;
};
// A short trim plate may go, but never open a new gap through a supporting post.
export const reduceDetails = (groups: Detail[][], kept: Set<string>) => {
  const all = groups.flat();
  const bounds = envelope(all);
  const supports = (p: Detail) => p.min[1] === bounds.min[1];
  for (const id of [...kept].reverse()) {
    const i = groups.findIndex((g) => g.length === 1 && g[0]!.node.id === id);
    if (i < 0) continue;
    const p = groups[i]![0]!;
    const parts = all.filter((q) => q.driver === p.driver);
    if (supports(p) || separates(parts, p)) continue;
    const rest = parts.filter((q) => p !== q);
    if (!rest.some((q) => touches(p, q))) continue;
    if (
      !axes.every((axis) =>
        rest.some((q) => q.min[axis] <= p.min[axis] && q.max[axis] >= p.max[axis]),
      )
    )
      continue;
    groups.splice(i, 1);
    return kept.delete(id);
  }
  return mergeContact(
    groups,
    (a, b) => a[0]!.driver === b[0]!.driver && a.some((p) => b.some((q) => touches(p, q))),
    (a, b, left, right) => ({
      cost: area(envelope([a, b])) - area(a) - area(b),
      support: left.some(supports) || right.some(supports),
    }),
  );
};
