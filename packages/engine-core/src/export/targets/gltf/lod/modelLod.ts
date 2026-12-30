import { MODEL_LOD } from '../../../../model/compiled';
import { projectCardinalBasis } from '../../../../model/identity';
import { CUBE_FACE_FRAMES } from '../../../../model/scene';
import { compareText } from '@ashfox/internal-contracts';
import {
  collectAnimatedNodeIds,
  CUBE_FACE_DIRECTIONS,
  buildPrimitivePolygons,
  sealCanonicalBoneFrame,
  cubeFaceCorners,
  type Vec3,
  type BoneNode,
  type CubeFaceDirection,
  type CubeNode,
  type AxisCubeNode,
  type CylinderNode,
  type PlaneNode,
  type ProjectDocument,
  type SceneNode,
  type TaperNode,
  type WedgeNode,
} from '../../../../model';
import { localCorners } from '../../../../model/measurement/geometry';
import { partBounds, type ModelAabb } from '../../../../model/collider';
import type { CanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { compileOpaqueCubeFaceOcclusion } from '../../../occlusion/cube';
import type { GltfPrimitiveData } from '../contract';
import type { GltfGeometryOptions } from '../mesh/binary';
import type { LinearRgb } from '../../../../textures/colorSpace';
import { resolveLod2FaceColor } from './lodMat';
import {
  computeModelBoundsAndPartSizes,
  collectLodTextures,
  filterLodAnims,
  lodGeometryOptions,
  retainedDetails,
  VEHICLE_ENDPOINT_RATIO,
  MODEL_LOD_DISTANCES,
  type ModelBoundsAnalysis,
  type ModelLod2Mesh,
} from './modelLodShell';
import { invertAffineMat4, transformPointMat4, type Mat4 } from '../../../../math/affine';
import {
  findDrivingJointId,
  primitiveDataForGltfNode,
  transformPrimitiveByWorldMat4,
} from '../mesh/transform';
import {
  add3,
  sub3,
  scale3,
  length3,
  cross3,
  isIdentityRotation,
  isIdentityScale,
} from '../../../../math/vec3';

const BONE_DROP = 0.55;

interface Lod2Ctx {
  doc: ProjectDocument;
  worlds: ReadonlyMap<string, Mat4>;
  opts: GltfGeometryOptions;
  rasters: Map<string, CanonicalTextureRaster | null>;
  colorsCache: Map<string, LinearRgb>;
  positions: number[];
  normals: number[];
  colors: number[];
  indices: number[];
  missing?: string;
}

type LodPartNode = CubeNode | TaperNode | WedgeNode | CylinderNode | PlaneNode;

const isLodPart = (node: SceneNode): node is LodPartNode =>
  node.kind === 'cube' ||
  node.kind === 'taper' ||
  node.kind === 'wedge' ||
  node.kind === 'cylinder' ||
  node.kind === 'plane';

const boneDepth = (id: string, nodes: Readonly<Record<string, SceneNode>>) => {
  let d = 0;
  for (let c = nodes[id]; c && c.parentId !== null; c = nodes[c.parentId]) d += 1;
  return d;
};

const isLeafBone = (
  b: BoneNode,
  nodes: Readonly<Record<string, SceneNode>>,
  kids: ReadonlyMap<string, number>,
) =>
  Boolean(
    b.parentId &&
    nodes[b.parentId]?.kind === 'bone' &&
    (kids.get(b.id) ?? 0) === 0 &&
    isIdentityRotation(b.transform.rotation) &&
    isIdentityScale(b.transform.scale),
  );

const collectProtectedBones = (
  document: ProjectDocument,
  animated: ReadonlySet<string>,
): Set<string> => {
  const protectedBones = new Set<string>();
  for (const target of animated) {
    let currId: string | null = target;
    while (currId !== null && !protectedBones.has(currId)) {
      protectedBones.add(currId);
      currId = document.scene.nodes[currId]?.parentId ?? null;
    }
  }
  return protectedBones;
};

const pickFlatBones = (
  nodes: Readonly<Record<string, SceneNode>>,
  vis: ReadonlySet<string>,
  kept: ReadonlySet<string>,
  a: ModelBoundsAnalysis,
  protectedBones: ReadonlySet<string>,
) => {
  const bones = Object.values(nodes).filter(
    (n): n is BoneNode => n.kind === 'bone' && vis.has(n.id),
  );
  if (bones.length <= 2) return new Map<string, string>();
  const [kids, vol] = [new Map<string, number>(), new Map<string, number>()];
  for (const b of bones) if (b.parentId) kids.set(b.parentId, (kids.get(b.parentId) ?? 0) + 1);
  for (const id of kept) {
    const pid = nodes[id]?.parentId;
    if (pid) vol.set(pid, (vol.get(pid) ?? 0) + (a.parts.get(id)?.volume ?? 0));
  }
  const target = Math.max(1, Math.round(bones.length * BONE_DROP));
  const cands = bones
    .filter((b) => !protectedBones.has(b.id) && isLeafBone(b, nodes, kids))
    .sort(
      (x, y) =>
        boneDepth(y.id, nodes) - boneDepth(x.id, nodes) ||
        (vol.get(x.id) ?? 0) - (vol.get(y.id) ?? 0) ||
        compareText(x.id, y.id),
    );
  return new Map(cands.slice(0, target).map((b) => [b.id, b.parentId!]));
};

const remapNode = (
  node: SceneNode,
  kept: ReadonlySet<string>,
  flat: ReadonlyMap<string, string>,
): SceneNode | null => {
  if (isLodPart(node) && !kept.has(node.id)) return null;
  if (node.kind === 'bone') {
    if (flat.has(node.id)) return null;
    const t = node.transform;
    const copy: BoneNode = {
      ...node,
      transform: {
        position: [...t.position],
        rotation: [...t.rotation],
        scale: [...t.scale],
        pivot: [...t.pivot],
      },
    };
    sealCanonicalBoneFrame(copy);
    return copy;
  }
  // A flattened bone is a pure translation (isLeafBone), and child translations are
  // origin - parentOrigin with absolute origins, so composing the rest matrices
  // (grandparent * bone * child) leaves the child's position unchanged: only re-parent.
  const fp = node.parentId ? flat.get(node.parentId) : undefined;
  return fp ? { ...node, parentId: fp } : node;
};

const axes = [0, 1, 2] as const;
const touches = (a: ModelAabb, b: ModelAabb, gap = 0) =>
  axes.every((i) => a.min[i] <= b.max[i] + gap + 1e-7 && a.max[i] >= b.min[i] - gap - 1e-7);
const envelope = (parts: readonly ModelAabb[]) => partBounds(parts.flatMap((p) => [p.min, p.max]));
const area = (box: ModelAabb) => {
  const [x, y, z] = sub3(box.max, box.min);
  return x * y + y * z + z * x;
};

interface Detail extends ModelAabb {
  node: LodPartNode;
  driver: string;
  binding?: string;
}

interface Region extends Detail {
  joint: BoneNode;
  binding: string;
}

// Resolve both source attachments and emitted joints in the original skeleton.
// An independently animated attachment keeps its own outline.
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
  // LOD1 and decoded coverage use the whole chain. A rigid far wall
  // follows the first keyed frame on the way up that chain.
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

const figureRegions = (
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

// Both tiers use the same bind-space geometry and joint ownership as the near mesh.
export interface LodAnalysis extends ModelBoundsAnalysis {
  animated: ReadonlySet<string>;
  regions: ReturnType<typeof figureRegions>;
  details: Detail[];
  anchors: ReadonlyMap<string, string>;
}

// Only keyed transforms and live pose controls separate rigid frames.
// The original joint remains addressable by reactions on retained geometry.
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
  const regions = figureRegions(doc, bounds, lod, animated);
  const details: Detail[] = [];
  const anchors = new Map<string, string>();
  const analysis = { ...bounds, animated, regions, details, anchors };
  if (regions || doc.states) return analysis;
  for (const p of bounds.parts.values()) {
    const node = doc.scene.nodes[p.id]!;
    if (!isLodPart(node) || (p.restHidden && !animated.size)) continue;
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

// Removing a bridge can detach a small boot just as easily as a large head.
// Test connectivity only between the neighbours of the candidate.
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

const canResize = (node: LodPartNode): node is AxisCubeNode | TaperNode =>
  node.kind === 'taper' || (node.kind === 'cube' && node.geometryMode === 'axis-box');

const texturedGroups = (groups: Detail[][], worlds: ModelBoundsAnalysis['worlds']) => {
  const selected = new Map<string, SceneNode>();
  for (const group of groups) {
    const { node } = group[0]!;
    if (group.length === 1 || !canResize(node)) {
      selected.set(node.id, node);
      continue;
    }
    // Fit all corners in the surviving part's frame, even for rotated neighbours.
    const inverse = invertAffineMat4(worlds.get(node.id)!);
    const points = group.flatMap(({ node: n }) =>
      localCorners(n).map((v) => {
        const world = transformPointMat4(worlds.get(n.id)!, scale3(v, 1 / 16));
        return add3(node.transform.pivot, scale3(transformPointMat4(inverse, world), 16));
      }),
    );
    const { min: from, max: to } = partBounds(points);
    selected.set(node.id, { ...node, bounds: { from, to }, inflate: 0 });
  }
  return selected;
};

// At the reference camera, a voxel protrusion subtending a pixel is visible.
export const pixelsPerMeter = (tier: 1 | 2) =>
  360 / Math.tan((52 * Math.PI) / 360) / MODEL_LOD_DISTANCES[tier];

// A single frame can carry several planted supports. Keep the gap between
// them even when the author bound the whole lower body to one joint.
const planted = (island: Region[], floor: number) => {
  const main = island[0]!;
  if (main.joint.limb || main.min[1] <= floor) return [];
  const feet = connectedGroups(island.filter((p) => p.min[1] < main.min[1])).filter((g) =>
    g.some((p) => p.min[1] === floor),
  );
  return feet.length > 1 ? feet : [];
};

// Grow the reach up to one pixel at the switch. A gap across a broad
// surface remains visible even if its width alone is subpixel.
const reaches = [0.25, 0.5, 1];
const visibleMasses = (
  parts: Region[],
  tier: 1 | 2,
  reach: number,
  islands?: ReadonlyMap<Region, Region[]>,
) => {
  const scale = pixelsPerMeter(tier);
  const gap = reach / scale;
  return connectedGroups(parts, gap, (a, b) => {
    if (touches(a, b)) return !islands;
    if (islands && islands.get(a) === islands.get(b)) return false;
    if (!reach || a.node.parentId !== b.node.parentId) return false;
    const distance = Math.max(
      ...axes.map((i) => Math.max(a.min[i] - b.max[i], b.min[i] - a.max[i])),
    );
    const span = (p: Region) => Math.max(...sub3(p.max, p.min));
    return distance <= gap && distance * Math.min(span(a), span(b)) * scale * scale < 1;
  });
};

const figureGroups = (parts: Region[], tier: 1 | 2, reach = 0) => {
  const chains = new Map<string, Region[]>();
  for (const part of parts) {
    const driver = tier === 2 ? part.binding : part.driver;
    const list = chains.get(driver) ?? [];
    list.push(part);
    chains.set(driver, list);
  }
  const floor = envelope(parts).min[1];
  const scale = pixelsPerMeter(tier);
  const groups = [];
  for (const chain of chains.values()) {
    chain.sort((a, b) => area(b) - area(a) || compareText(a.node.id, b.node.id));
    for (const island of visibleMasses(chain, tier, reach)) {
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
      for (const horn of visibleMasses(crown, tier, reach))
        groups.push({ parts: horn, tip: true, support: false });
    }
  }
  return groups;
};

type FigureGroup = ReturnType<typeof figureGroups>[number];

const figureOutline = (
  regions: Region[],
  owners: ReadonlySet<string>,
  protectedBones: Set<string>,
) => {
  const ordered = regions
    .slice()
    .sort((a, b) => area(b) - area(a) || compareText(a.node.id, b.node.id));
  const required = new Set(owners);
  const islands = new Map<Region, Region[]>();
  const floor = envelope(ordered).min[1];
  for (const { parts } of figureGroups(ordered, 1)) {
    required.add(parts[0]!.node.id);
    for (const p of parts) {
      islands.set(p, parts);
      protectedBones.add(p.joint.id);
      if (p.min[1] === floor || separates(parts, p)) required.add(p.node.id);
    }
    const bounds = envelope(parts);
    for (const axis of axes)
      for (const side of ['min', 'max'] as const) {
        const end = parts.find((p) => p[side][axis] === bounds[side][axis])!;
        // Preserve paired projections of equal size on the same silhouette edge.
        for (const p of parts)
          if (p[side][axis] === end[side][axis] && area(p) === area(end)) required.add(p.node.id);
      }
  }
  return { ordered, required, islands };
};

interface ProjectedFigure {
  parts: Region[];
  capacity: number;
  project: (joint: string, vertices: Vec3[], tier?: 1 | 2) => number[];
}

// Recompute visibility for each proposed selection, but lower and pose only
// a changed shape or face mask. Rigid welding leaves the index count intact.
const figureMeasure = (
  doc: ProjectDocument,
  worlds: ModelBoundsAnalysis['worlds'],
  { project, capacity }: ProjectedFigure,
) => {
  const geometry = (node: SceneNode, opts: GltfGeometryOptions) => {
    const prims = primitiveDataForGltfNode(doc, node, opts);
    const triangles = prims.reduce((n, p) => n + p.indices.length / 3, 0);
    if (!triangles) return { triangles, ends: [] };
    const joint = node.parentId!;
    const inverse = invertAffineMat4(worlds.get(joint)!);
    const world = worlds.get(node.id)!;
    const points: Vec3[] = [];
    for (const { indices, positions } of prims)
      for (const i of new Set(Array.from(indices))) {
        const v = transformPointMat4(world, [
          positions[i * 3]!,
          positions[i * 3 + 1]!,
          positions[i * 3 + 2]!,
        ]);
        points.push(scale3(transformPointMat4(inverse, v), 16));
      }
    return { triangles, ends: project(joint, points) };
  };
  const cache = new Map<string, Map<string, ReturnType<typeof geometry>>>();
  return (selected: Map<string, SceneNode>) => {
    const occ = compileOpaqueCubeFaceOcclusion(retainedPartsDocument(doc, selected));
    const opts = lodGeometryOptions(occ);
    const covered = new Uint8Array(capacity);
    const providers = new Map<string, number[]>();
    let cost = 0;
    for (const node of selected.values()) {
      // A later merge can refit an unchanged group into a fresh node.
      const fit =
        node !== doc.scene.nodes[node.id] && isLodPart(node) && canResize(node)
          ? node.bounds.from + '/' + node.bounds.to
          : '';
      const key = fit + ':' + [...(occ.get(node.id) ?? [])].join();
      const shapes = cache.get(node.id) ?? new Map<string, ReturnType<typeof geometry>>();
      const shape = shapes.get(key) ?? geometry(node, opts);
      shapes.set(key, shape);
      cache.set(node.id, shapes);
      cost += shape.triangles;
      providers.set(node.id, shape.ends);
      for (const end of shape.ends) covered[end] = 1;
    }
    return { selected, cost, covered, providers };
  };
};

interface Coverage<T> {
  providers: Map<T, number[]>;
  covered: Uint8Array;
}

// A single provider must survive. A null entry has more than one choice.
const uncoveredEndpoints = <T>(required: Set<T>, { providers, covered }: Coverage<T>, skip?: T) => {
  const choices = new Map<number, T | null>();
  const missing = covered.slice();
  for (const id of required) for (const end of providers.get(id) ?? []) missing[end] = 0;
  for (const [id, ends] of providers) {
    if (id === skip || required.has(id)) continue;
    for (const end of ends) {
      if (!missing[end]) continue;
      choices.set(end, choices.has(end) ? null : id);
    }
  }
  return choices;
};

// Resolve sole providers first, then prefer the part satisfying the most
// outstanding endpoints. The outline's area and ID order breaks ties.
const reserveEndpoints = <T>(required: Set<T>, source: Coverage<T>, skip?: T) => {
  const choices = uncoveredEndpoints(required, source, skip);
  const { providers } = source;
  const keep = new Set(required);
  const reserve = (id: T) => {
    keep.add(id);
    for (const end of providers.get(id)!) choices.delete(end);
  };
  for (const id of choices.values()) if (id !== null) reserve(id);
  const alternatives = [];
  while (choices.size) {
    let best: T | undefined,
      score = 0;
    for (const [id, ends] of providers) {
      if (id === skip || keep.has(id)) continue;
      const gain = ends.reduce((n, e) => n + Number(choices.has(e)), 0);
      if (gain > score) {
        best = id;
        score = gain;
      }
    }
    reserve(best!);
    alternatives.push(best!);
  }
  return { keep, alternatives };
};

const compactFigure = (
  { ordered, islands }: ReturnType<typeof figureOutline>,
  owners: ReadonlySet<string>,
  budget: number,
  worlds: ModelBoundsAnalysis['worlds'],
  measure: ReturnType<typeof figureMeasure>,
  covers: (plan: ReturnType<typeof measure>) => boolean,
  keep: Set<string>,
) => {
  const canFit = ({ node }: Region) =>
    !owners.has(node.id) &&
    canResize(node) &&
    CUBE_FACE_DIRECTIONS.every((d) => node.faces[d].enabled);
  const canJoin = ([first]: Region[], [second]: Region[]) =>
    islands.get(first!) === islands.get(second!) &&
    first!.node.parentId === second!.node.parentId &&
    canFit(first!) &&
    !owners.has(second!.node.id);
  const mandatory = ordered.filter((p) => keep.has(p.node.id));
  let groups = mandatory.map((p) => [p]);
  let plan = measure(texturedGroups(groups, worlds));
  const singles = new Set(mandatory.filter(canFit));
  const fixed = groups.filter((g) => !singles.has(g[0]!));
  const accept = (next: Region[][]) => {
    const proposal = measure(texturedGroups(next, worlds));
    if (!covers(proposal)) return false;
    groups = next;
    plan = proposal;
    return true;
  };
  for (const reach of reaches) {
    if (plan.cost <= budget) break;
    const masses = visibleMasses([...singles], 1, reach, islands);
    if (masses.length + fixed.length < groups.length) accept([...fixed, ...masses]);
  }
  while (plan.cost > budget) {
    const next = groups.map((g) => g.slice());
    if (
      !mergeContact(
        next,
        (p) => p.joint.role === 'head',
        canJoin,
        (a, b) => area(envelope([a, b])) - Math.max(area(a), area(b)),
      ) ||
      !accept(next)
    )
      break;
  }
  return plan;
};

const middleFigure = (
  doc: ProjectDocument,
  figure: ProjectedFigure,
  owners: ReadonlySet<string>,
  budget: number,
  protectedBones: Set<string>,
  worlds: ModelBoundsAnalysis['worlds'],
) => {
  const outline = figureOutline(figure.parts, owners, protectedBones);
  const { ordered, required } = outline;
  const measure = figureMeasure(doc, worlds, figure);
  const source = measure(new Map(ordered.map((p) => [p.node.id, p.node])));
  const covers = (plan: typeof source) => {
    for (let i = 0; i < source.covered.length; i++)
      if (source.covered[i] && !plan.covered[i]) return false;
    return true;
  };
  const compact = (keep: Set<string>) =>
    compactFigure(outline, owners, budget, worlds, measure, covers, keep);
  let { keep, alternatives } = reserveEndpoints(required, source);
  let plan = compact(keep);
  // Bound exchanges to one exclusion per discretionary provider.
  for (const skip of alternatives) {
    if (plan.cost <= budget && covers(plan)) break;
    const candidate = reserveEndpoints(required, source, skip).keep;
    const next = compact(candidate);
    if (next.cost <= budget && covers(next)) {
      keep = candidate;
      plan = next;
    }
  }
  for (const p of ordered) {
    if (keep.has(p.node.id) || plan.cost + 2 > budget) continue;
    const next = measure(new Map(plan.selected).set(p.node.id, p.node));
    if (next.cost <= budget && covers(next)) plan = next;
  }
  return plan.selected;
};

const isVehicle = (lod: typeof MODEL_LOD) => 'kind' in lod && lod.kind === 'vehicle';

/** Reserve the surfaces addressed by paint tracks before spending the remaining triangle budget. */
const texturedParts = (
  document: ProjectDocument,
  analysis: LodAnalysis,
  protectedBones: Set<string>,
  lod: typeof MODEL_LOD,
  regions: ProjectedFigure | undefined,
) => {
  const owners = new Set<string>();
  for (const node of Object.values(document.scene.nodes)) {
    if (node.kind !== 'locator' || !node.patch) continue;
    // Patch slots append the stamp ID and, for a second layer, its namespace to the part ID.
    const { slot, second } = node.patch;
    owners.add(
      slot
        .split('/')
        .slice(0, second ? -2 : -1)
        .join('/'),
    );
  }
  const budget = analysis.lod0TriCount * lod.targetLod1Ratio;
  if (isVehicle(lod)) return middleVehicle(analysis, owners, budget);
  if (regions)
    return middleFigure(document, regions, owners, budget, protectedBones, analysis.worlds);
  const kept = detailSelection(analysis, budget, owners);
  return new Map([...kept].map((id) => [id, document.scene.nodes[id]!]));
};

/** Produces a simplified LOD1 ProjectDocument by pruning small parts and flattening leaf bones. */
export const buildModelLod1Document = (
  document: ProjectDocument,
  lod: typeof MODEL_LOD,
  analysis: LodAnalysis,
  regions: ProjectedFigure | undefined,
): ProjectDocument => {
  const vis = analysis.visibleNodeIds;
  const protectedBones = collectProtectedBones(document, analysis.animated);
  if (analysis.anchors.size)
    for (const p of analysis.details) if (p.binding) protectedBones.add(p.binding);
  const selected = texturedParts(document, analysis, protectedBones, lod, regions);
  const kept = new Set(selected.keys());
  const flat = isVehicle(lod)
    ? new Map<string, string>()
    : pickFlatBones(document.scene.nodes, vis, kept, analysis, protectedBones);
  const nodes: Record<string, SceneNode> = {};
  for (const node of Object.values(document.scene.nodes)) {
    const out = vis.has(node.id) ? remapNode(selected.get(node.id) ?? node, kept, flat) : null;
    if (out) nodes[node.id] = out;
  }
  return {
    ...document,
    scene: {
      roots: document.scene.roots.filter((id) => Boolean(nodes[id])),
      nodes,
    },
    textures: collectLodTextures(document, nodes),
    animations: filterLodAnims(document, nodes),
  };
};

const faceColor = (
  ctx: Lod2Ctx,
  tid: string | null,
  uv?: readonly [number, number, number, number],
) => resolveLod2FaceColor(ctx.doc, ctx.rasters, ctx.colorsCache, tid, uv);

const lod2PartPrims = (
  ctx: Lod2Ctx,
  node: LodPartNode,
): { prims: GltfPrimitiveData[]; rgbs: LinearRgb[] } => {
  const prims = primitiveDataForGltfNode(ctx.doc, node, ctx.opts);
  if (node.kind === 'plane') {
    const dirs = (['front', 'back'] as const).filter(
      (d) => (d === 'front' || node.sidedness === 'double') && node.faces[d].enabled,
    );
    return {
      prims,
      rgbs: dirs.map((d) => faceColor(ctx, node.faces[d].textureId, node.faces[d].uv)),
    };
  }
  const dirs: readonly CubeFaceDirection[] =
    node.kind === 'cube'
      ? CUBE_FACE_DIRECTIONS.filter(
          (d) => node.faces[d].enabled && !ctx.opts.cubeFaceOcclusion?.get(node.id)?.has(d),
        )
      : buildPrimitivePolygons(node)
          .filter((p) => node.faces[p.direction].enabled && p.vertices.length >= 3)
          .map((p) => p.direction);
  return {
    prims,
    rgbs: dirs.map((d) => faceColor(ctx, node.faces[d].textureId, node.faces[d].uv)),
  };
};

const appendLod2Prims = (ctx: Lod2Ctx, node: LodPartNode, world: Mat4): void => {
  const { prims, rgbs } = lod2PartPrims(ctx, node);
  for (let pIdx = 0; pIdx < prims.length; pIdx += 1) {
    const prim = transformPrimitiveByWorldMat4(prims[pIdx]!, world, null);
    const rgb = rgbs[pIdx]!;
    const base = ctx.positions.length / 3;
    for (let i = 0; i < prim.positions.length; i += 3) {
      ctx.positions.push(prim.positions[i]!, prim.positions[i + 1]!, prim.positions[i + 2]!);
      ctx.normals.push(prim.normals[i]!, prim.normals[i + 1]!, prim.normals[i + 2]!);
      ctx.colors.push(rgb[0]!, rgb[1]!, rgb[2]!);
    }
    for (let i = 0; i < prim.indices.length; i += 1) ctx.indices.push(base + prim.indices[i]!);
  }
};

const regionColor = (ctx: Lod2Ctx, parts: Detail[]): Vec3 => {
  let sum: Vec3 = [0, 0, 0],
    total = 0;
  for (const { node } of parts) {
    const world = ctx.worlds.get(node.id)!;
    const { prims, rgbs } = lod2PartPrims(ctx, node);
    for (const [index, prim] of prims.entries()) {
      const vertex = (i: number) => {
        const j = 3 * prim.indices[i]!;
        return transformPointMat4(world, [
          prim.positions[j]!,
          prim.positions[j + 1]!,
          prim.positions[j + 2]!,
        ]);
      };
      for (let i = 0; i < prim.indices.length; i += 3) {
        const a = vertex(i);
        const weight = length3(cross3(sub3(vertex(i + 1), a), sub3(vertex(i + 2), a)));
        total += weight;
        sum = add3(sum, scale3(rgbs[index]!, weight));
      }
    }
  }
  return scale3(sum, total ? 1 / total : 0);
};

const boxFaces = (
  ctx: Lod2Ctx,
  box: ModelAabb,
  color: Vec3,
  faces: readonly CubeFaceDirection[] = CUBE_FACE_DIRECTIONS,
) => {
  for (const face of faces) {
    const start = ctx.positions.length / 3;
    for (const v of cubeFaceCorners(face, box.min, box.max)) {
      ctx.positions.push(...v);
      ctx.normals.push(...CUBE_FACE_FRAMES[face].normal);
      ctx.colors.push(...color);
    }
    ctx.indices.push(start, start + 1, start + 2, start, start + 2, start + 3);
  }
};

// Sweep the longest axis so a row of separated details only visits nearby
// boxes. Traverse neighbours in source order, independent of the sweep axis.
const connectedGroups = <T extends ModelAabb>(
  parts: T[],
  gap = 0,
  bridge: (a: T, b: T) => boolean = touches,
) => {
  const bounds = envelope(parts);
  const size = sub3(bounds.max, bounds.min);
  const axis = axes.reduce((a, b) => (size[a] >= size[b] ? a : b));
  const order = parts.map((_, i) => i).sort((a, b) => parts[a]!.min[axis] - parts[b]!.min[axis]);
  const edges = parts.map((): number[] => []);
  for (const [k, i] of order.entries()) {
    const a = parts[i]!;
    for (let n = k + 1; n < order.length; n++) {
      const j = order[n]!,
        b = parts[j]!;
      if (b.min[axis] > a.max[axis] + gap + 1e-7) break;
      if (!bridge(a, b)) continue;
      edges[i]!.push(j);
      edges[j]!.push(i);
    }
  }
  const groups: T[][] = [];
  const seen = new Set<number>();
  for (const start of parts.keys()) {
    if (seen.has(start)) continue;
    const queue = [start];
    seen.add(start);
    for (const i of queue)
      for (const j of edges[i]!.sort((a, b) => a - b)) {
        if (seen.has(j)) continue;
        seen.add(j);
        queue.push(j);
      }
    groups.push(queue.map((i) => parts[i]!));
  }
  return groups;
};

// Spend contacts away from the feet first, then minimise the added silhouette.
// Traversal follows the canonical scene order, including equal-cost ties.
const mergeContact = <T extends Detail>(
  groups: T[][],
  supports?: (part: T) => boolean,
  allow?: (a: T[], b: T[]) => boolean,
  score = (a: ModelAabb, b: ModelAabb) => area(envelope([a, b])) - area(a) - area(b),
) => {
  let best: { into: T[]; index: number; cost: number; support: boolean } | undefined;
  const bounds = groups.map(envelope);
  for (const [i, into] of groups.entries()) {
    for (let j = i + 1; j < groups.length; j++) {
      const other = groups[j]!;
      if (!into.some((p) => other.some((q) => touches(p, q)))) continue;
      const a = bounds[i]!,
        b = bounds[j]!;
      const cost = score(a, b);
      if (allow && !allow(into, other)) continue;
      const support = supports ? [...into, ...other].some(supports) : false;
      if (!best || (best.support === support ? cost < best.cost : best.support))
        best = { into, index: j, cost, support };
    }
  }
  if (!best) return false;
  best.into.push(...groups.splice(best.index, 1)[0]!);
  return true;
};

// Only share a wall across overlapping rigid attachments. A touching
// joint can mark the end of a limb, with a different binding on its edge.
const rigidWall = (parts: Region[]) => {
  if (parts.every((p) => p.joint.id === p.binding)) return true;
  if (parts.some((p) => p.joint.limb || p.joint.role === 'neck')) return false;
  return (
    connectedGroups(
      parts,
      0,
      (a, b) =>
        a.joint === b.joint || axes.every((i) => a.min[i] < b.max[i] && b.min[i] < a.max[i]),
    ).length === 1
  );
};

const vertical = CUBE_FACE_DIRECTIONS.filter((d) => d !== 'up' && d !== 'down');

// The outer wall is double-sided. At a planted support, reserve its sole
// before the opposite wall. A tip needs the forward and lateral projections.
const outlineFaces = (
  doc: ProjectDocument,
  box: ModelAabb,
  group: FigureGroup,
  support: boolean,
  reach: number,
): CubeFaceDirection[] => {
  const { parts, tip } = group;
  const joint = parts[0]!.joint;
  const [axis] = projectCardinalBasis(doc.settings.forward).right;
  const sign = box.min[axis] + box.max[axis] < 0 ? -1 : 1;
  const [width, height, depth] = sub3(box.max, box.min);
  const narrow = reach
    ? parts.some((p) => p.joint.role === 'lower_limb' || p.joint.role === 'neck')
    : joint.role === 'tail' ||
      joint.role === 'digit' ||
      joint.role === 'neck' ||
      joint.limb === 'wing';
  const compact =
    reach === 1 &&
    !support &&
    joint.role !== 'head' &&
    parts[0]!.driver === parts[0]!.binding &&
    rigidWall(parts);
  if (compact || tip || narrow || (support && height < Math.min(width, depth)))
    return [doc.settings.forward, vertical.find((d) => CUBE_FACE_FRAMES[d].normal[axis] === sign)!];
  return vertical.filter((d) => (!reach && !support) || CUBE_FACE_FRAMES[d].normal[axis] !== -sign);
};

const capPriority = (joint: BoneNode) => {
  if (joint.limb === 'leg') return 3;
  if (joint.limb) return 2;
  return joint.role === 'head' ? 1 : 0;
};

// A centre plane turns edge-on in profile. Spend spare walls on
// the thinnest silhouettes before optional caps, outermost first.
const profileFace = (box: ModelAabb, axis: number, i: number) => {
  const extent = sub3(box.max, box.min);
  const side = axes.filter((a) => a !== axis).sort((a, b) => extent[a] - extent[b])[0]!;
  if (!extent[side] || extent[axis]! * pixelsPerMeter(2) < 1) return [];
  const sign = box.min[side] + box.max[side] < 0 ? -1 : 1;
  const face = CUBE_FACE_DIRECTIONS.find((d) => CUBE_FACE_FRAMES[d].normal[side] === sign)!;
  const size = Math.abs(box.min[side] + box.max[side]);
  // Compare the exposed side area to the two ends of the strip.
  // Both areas contain the same thickness.
  const priority = Math.max(...extent) / (2 * extent[side]);
  return [{ i, face, size, priority, required: false }];
};

const extraFaces = (groups: FigureGroup[], boxes: ReturnType<typeof fitOutline>[], gap: number) => {
  return groups
    .flatMap(({ parts }, i) => {
      const box = boxes[i]!;
      if (box.plane) return rigidWall(parts) ? profileFace(box, box.plane.axis, i) : [];
      const neighbours = boxes.filter((other) => other !== box && touches(box, other, gap));
      const limb = parts[0]!.joint.limb;
      const end = limb || groups[i]!.support ? 'down' : 'up';
      const size = (box.max[0] - box.min[0]) * (box.max[2] - box.min[2]);
      return (['down', 'up'] as const).flatMap((face) => {
        // A cap buried against a rigid neighbour cannot become visible in motion.
        if (
          neighbours.some(
            (other) =>
              groups[boxes.indexOf(other)]!.parts.every((p) => p.joint === parts[0]!.joint) &&
              parts.every((p) => p.joint === parts[0]!.joint) &&
              other.min[0] <= box.min[0] &&
              other.max[0] >= box.max[0] &&
              other.min[2] <= box.min[2] &&
              other.max[2] >= box.max[2] &&
              (face === 'down' ? other.max[1] === box.min[1] : other.min[1] === box.max[1]),
          )
        )
          return [];
        const required = face === end && (groups[i]!.support || !neighbours.length);
        const priority = face === end ? capPriority(parts[0]!.joint) : 0;
        return [{ i, face, priority, size, required }];
      });
    })
    .sort(
      (a, b) =>
        Number(b.required) - Number(a.required) || b.priority - a.priority || b.size - a.size,
    );
};

// A double-sided centre plane is within the current screen-space error of
// both walls. Keep actual ground contacts and individual extremities.
const fitOutline = (box: ModelAabb, gap: number, support: boolean, tip: boolean) => {
  const min: [number, number, number] = [...box.min],
    max: [number, number, number] = [...box.max];
  if (gap && !support && !tip) {
    const axis = axes.find((i) => max[i] - min[i] <= 2 * gap);
    if (axis !== undefined) {
      const plane = CUBE_FACE_DIRECTIONS.find((d) => CUBE_FACE_FRAMES[d].normal[axis] === 1)!;
      return { min, max, plane: { face: plane, axis } };
    }
  }
  return { min, max };
};

// Rigid sections in one chain each retain their own profile. The
// projected ends decide which transverse walls the chain also needs.
const interiorSection = (
  g: FigureGroup,
  groups: FigureGroup[],
  boxes: ReturnType<typeof fitOutline>[],
  i: number,
) => {
  const main = g.parts[0]!;
  if (boxes[i]!.plane || g.support || g.tip || g.detached || !rigidWall(g.parts)) return false;
  return groups.some(
    (other, j) =>
      other.parts[0]!.driver === main.driver &&
      other.parts[0]!.binding !== main.binding &&
      boxes[j]!.max[1] > boxes[i]!.min[1] &&
      boxes[j]!.min[1] < boxes[i]!.max[1] &&
      touches(boxes[i]!, boxes[j]!),
  );
};

const fillSpareWalls = (
  groups: FigureGroup[],
  boxes: ReturnType<typeof fitOutline>[],
  faces: CubeFaceDirection[][],
  extras: ReturnType<typeof extraFaces>,
  spare: number,
) => {
  const optional = extras.filter((x) => !x.required);
  for (const { i, face } of optional.slice(0, spare)) faces[i]!.push(face);
  let extra = spare - optional.length;
  for (const [i, group] of groups.entries()) {
    if (extra <= 0 || group.tip || boxes[i]!.plane) continue;
    for (const d of vertical) {
      if (extra <= 0 || faces[i]!.includes(d)) continue;
      faces[i]!.push(d);
      extra--;
    }
  }
};

const figureFaces = (
  doc: ProjectDocument,
  groups: FigureGroup[],
  budget: number,
  reach: number,
  worlds: ModelBoundsAnalysis['worlds'],
  projection?: ProjectedFigure,
) => {
  const gap = reach / pixelsPerMeter(2);
  const boxes = groups.map((g) =>
    fitOutline(
      envelope(g.parts),
      g.detached ? 0 : gap,
      g.support,
      g.tip && connectedGroups(g.parts).length === 1,
    ),
  );
  const faces = groups.map((group, i) => {
    const box = boxes[i]!;
    if (box.plane) return [box.plane.face];
    return outlineFaces(
      doc,
      box,
      group,
      group.support && (gap > 0 || boxes.some((other) => other !== box && touches(other, box))),
      group.detached ? 0 : reach,
    );
  });
  if (groups.length * 2 > budget) return { groups, boxes, faces, gap };
  if (projection && reach === 1) {
    for (const [i, g] of groups.entries()) {
      if (interiorSection(g, groups, boxes, i))
        faces[i] = faces[i]!.filter(
          (f) =>
            CUBE_FACE_FRAMES[f].normal[projectCardinalBasis(doc.settings.forward).right[0]] !== 0,
        );
    }
  }
  let walls = faces.reduce((sum, f) => sum + f.length, 0);

  const extras = extraFaces(groups, boxes, gap);
  for (const { required, i, face } of extras)
    if (required) {
      faces[i]!.push(face);
      walls++;
    }
  if (projection) {
    walls += reserveWalls(doc, groups, boxes, faces, gap, worlds, projection);
  }
  const spare = Math.floor(Math.min(budget, MODEL_LOD.maxLod2Triangles) / 2) - walls;
  if (spare > 0) fillSpareWalls(groups, boxes, faces, extras, spare);
  return { groups, boxes, faces, gap };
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
  const expanded: { plan: ReturnType<typeof figureFaces>; triangles: number }[] = [];
  let smallest: (typeof expanded)[number] | undefined;
  for (const reach of [0, ...reaches]) {
    const groups = figureGroups(parts, 2, reach);
    // Without sampled validation, a reach can only fit a real subpixel bridge.
    if (reach && !posed && groups.every((g) => connectedGroups(g.parts).length === 1)) continue;
    groups.sort((a, b) => Number(a.tip) - Number(b.tip));
    // Even identical islands can change their wall count, plane thickness
    // or joint bindings. Let the decoded pose check decide each fit.
    const plan = figureFaces(doc, groups, budget, reach, worlds, posed ? figure : undefined);
    const triangles = plan.faces.reduce((n, f) => n + 2 * f.length, 0);
    if (!smallest || triangles < smallest.triangles) smallest = { plan, triangles };
    if (triangles > budget) continue;
    if (triangles <= MODEL_LOD.maxLod2Triangles) yield plan;
    else expanded.push({ plan, triangles });
  }
  if (smallest && smallest.triangles > budget) yield smallest.plan;
  for (const candidate of expanded.sort((a, b) => a.triangles - b.triangles)) yield candidate.plan;
}

// Only a full-height front or back wall can carry the span below a lateral cut.
// At the last reach the profile may end on the rigid upper section. Finer
// profiles keep the lower joint on the moving edge at the bend.
const limbCut = (
  parts: Region[],
  faces: CubeFaceDirection[],
  axis: number,
  depth: number,
  gap: number,
) => {
  if (
    !gap ||
    !faces.some((d) => CUBE_FACE_FRAMES[d].normal[depth] !== 0) ||
    !faces.some((d) => CUBE_FACE_FRAMES[d].normal[axis] !== 0)
  )
    return;
  const upper = parts.find((p) => p.joint.limb && p.joint.role === 'upper_limb');
  if (!upper) return;
  const lower =
    gap < 1 / pixelsPerMeter(2)
      ? parts.filter((p) => p.joint.role === 'lower_limb').sort((a, b) => b.max[1] - a.max[1])[0]
      : undefined;
  return { height: lower?.max[1] ?? upper.min[1], joint: lower?.joint };
};

const outlinePlan = (
  doc: ProjectDocument,
  group: FigureGroup,
  box: ReturnType<typeof fitOutline>,
  faces: CubeFaceDirection[],
  gap: number,
) => {
  const {
    forward: [depth, sign],
    right: [axis],
  } = projectCardinalBasis(doc.settings.forward);
  const { parts } = group;
  box = { ...box, min: [...box.min], max: [...box.max] };
  if (box.plane && faces.length === 1) {
    const { axis } = box.plane;
    box.min[axis] = box.max[axis] = (box.min[axis] + box.max[axis]) / 2;
  }
  const end = parts.find((p) => p.joint.role === 'end_limb');
  const neck = gap && parts.find((p) => p.joint.role === 'neck');
  const knee = limbCut(parts, faces, axis, depth, gap);
  if (knee) {
    if (box.min[axis] + box.max[axis] < 0) box.max[axis] += gap / 2;
    else box.min[axis] -= gap / 2;
  }
  const inset =
    gap === 1 / pixelsPerMeter(2) && !box.plane && !group.support && !group.tip && !group.detached;
  const front = sign === 1 ? box.max[depth] : box.min[depth];
  return CUBE_FACE_DIRECTIONS.filter((face) => faces.includes(face)).map((face) => {
    const side = CUBE_FACE_FRAMES[face].normal[axis] !== 0;
    const cut = side && knee;
    const min: Vec3 = cut ? [box.min[0], cut.height, box.min[2]] : box.min;
    const bottom = cut ? cut.joint : end?.joint;
    const binding = neck
      ? { axis: depth, edge: front, id: side ? neck.joint.id : parts[0]!.joint.id }
      : bottom
        ? { axis: 1, edge: min[1], id: bottom.id }
        : undefined;
    // Share the allowed error between the facing plane and its missing
    // rear edge while leaving the profile at full depth.
    if (inset && !binding && face === doc.settings.forward) {
      const a: [number, number, number] = [...min],
        b: [number, number, number] = [...box.max];
      a[depth] = b[depth] = front - (sign * gap) / 2;
      return { face, min: a, max: b };
    }
    return { face, min, max: box.max, binding };
  });
};

// Two perpendicular walls leave one vertical edge uncovered. Project the
// actual bindings across the whole chain before spending a wall on that edge.
const reserveWalls = (
  doc: ProjectDocument,
  groups: FigureGroup[],
  boxes: ReturnType<typeof fitOutline>[],
  faces: CubeFaceDirection[][],
  gap: number,
  worlds: ModelBoundsAnalysis['worlds'],
  { project, capacity }: ProjectedFigure,
) => {
  const front = doc.settings.forward;
  const back = CUBE_FACE_FRAMES[front].opposite;
  const options = groups.map((group, i) => {
    if (boxes[i]!.plane) return [];
    const sides = group.parts[0]!.joint.limb ? vertical : [front, back];
    return sides.filter((face) => !faces[i]!.includes(face));
  });
  const active = new Set(
    groups.filter((_, i) => options[i]!.length).map((g) => g.parts[0]!.driver),
  );
  // Only discretionary walls compete. Clear the ends already supplied by
  // the required walls of their chain without retaining their sample lists.
  const missing = new Uint8Array(capacity).fill(1);
  type Choice = { i: number; face: CubeFaceDirection };
  const providers = new Map<Choice, number[]>();
  for (const [i, group] of groups.entries()) {
    const { driver, binding } = group.parts[0]!;
    if (!active.has(driver)) continue;
    const selected = faces[i]!;
    for (const wall of outlinePlan(doc, group, boxes[i]!, [...selected, ...options[i]!], gap)) {
      const ends = wallEndpoints(wall, binding, worlds, project);
      if (selected.includes(wall.face)) for (const end of ends) missing[end] = 0;
      else providers.set({ i, face: wall.face }, ends);
    }
  }
  const { keep } = reserveEndpoints(new Set<Choice>(), { providers, covered: missing });
  for (const { i, face } of keep) faces[i]!.push(face);
  return keep.size;
};

const wallEndpoints = (
  wall: ReturnType<typeof outlinePlan>[number],
  driver: string,
  worlds: ModelBoundsAnalysis['worlds'],
  project: ProjectedFigure['project'],
) => {
  const vertices = new Map<string, Vec3[]>();
  for (const v of cubeFaceCorners(wall.face, wall.min, wall.max)) {
    const id = wallJoint(driver, v, wall.binding);
    const points = vertices.get(id) ?? [];
    points.push(v);
    vertices.set(id, points);
  }
  return [...vertices].flatMap(([joint, points]) => {
    const inverse = invertAffineMat4(worlds.get(joint)!);
    return project(
      joint,
      points.map((v) => scale3(transformPointMat4(inverse, v), 16)),
      2,
    );
  });
};

const appendFigure = (ctx: Lod2Ctx, plan: ReturnType<typeof figureFaces>, budget: number) => {
  const skin: NonNullable<ModelLod2Mesh['skin']> = { jointIds: [], joints: [] };
  const { groups, boxes, faces, gap } = plan;
  for (const [i, group] of groups.entries()) {
    const color = regionColor(ctx, group.parts);
    for (const wall of outlinePlan(ctx.doc, group, boxes[i]!, faces[i]!, gap)) {
      boxFaces(ctx, wall, color, [wall.face]);
      bindFarVertices(ctx, skin, group.parts[0]!.binding, wall.binding);
    }
    if (ctx.indices.length / 3 > budget) ctx.missing ??= group.parts[0]!.node.id;
  }
  return skin;
};

const retainedPartsDocument = (
  document: ProjectDocument,
  kept: ReadonlySet<string> | ReadonlyMap<string, SceneNode>,
): ProjectDocument => {
  const nodes: Record<string, SceneNode> = {};
  for (const node of Object.values(document.scene.nodes))
    if (!isLodPart(node) || kept.has(node.id))
      nodes[node.id] = 'get' in kept ? (kept.get(node.id) ?? node) : node;
  return { ...document, scene: { ...document.scene, nodes } };
};

type WallEdge = { id: string; axis: number; edge: number };
const wallJoint = (driver: string, v: readonly number[], end?: WallEdge, offset = 0) =>
  end && v[offset + end.axis] === end.edge ? end.id : driver;

const bindFarVertices = (
  ctx: Lod2Ctx,
  skin: NonNullable<ModelLod2Mesh['skin']>,
  driver: string,
  end?: WallEdge,
) => {
  const joint = (id: string) => {
    const index = skin.jointIds.indexOf(id);
    return index < 0 ? skin.jointIds.push(id) - 1 : index;
  };
  const index = joint(driver);
  while (skin.joints.length < ctx.positions.length / 3) {
    skin.joints.push(
      end ? joint(wallJoint(driver, ctx.positions, end, skin.joints.length * 3)) : index,
    );
  }
};

interface VehiclePart extends Detail {
  triangles: number;
  slab: boolean;
  volume: number;
}

// A stack with a common cross section is one box. Merge only flush slabs in
// the same rigid frame, never the empty space between two bodies or blades.
const joinSlabs = (groups: VehiclePart[][], axis: 0 | 1 | 2) => {
  const merged: VehiclePart[][] = [];
  const rows = new Map<string, VehiclePart[][]>();
  for (const group of groups) {
    if (!group[0]!.slab) {
      merged.push(group);
      continue;
    }
    const box = envelope(group);
    const key = JSON.stringify([
      group[0]!.driver,
      ...axes.filter((i) => i !== axis).flatMap((i) => [box.min[i], box.max[i]]),
    ]);
    const row = rows.get(key) ?? [];
    row.push(group);
    rows.set(key, row);
  }
  for (const row of rows.values()) {
    row.sort((a, b) => envelope(a).min[axis] - envelope(b).min[axis]);
    let last: VehiclePart[] | undefined;
    let end = 0;
    for (const group of row) {
      const box = envelope(group);
      if (last && end === box.min[axis]) last.push(...group);
      else {
        last = group;
        merged.push(group);
      }
      end = box.max[axis];
    }
  }
  return merged;
};

const vehicleParts = (a: LodAnalysis) => {
  const parts: VehiclePart[] = [];
  for (const box of a.details) {
    const { node } = box;
    const p = a.parts.get(node.id)!;
    if (!p.triCount) continue;
    const [x, y, z] = sub3(box.max, box.min);
    const slab =
      node.kind === 'cube' &&
      node.geometryMode === 'axis-box' &&
      p.exposedTriangles === 12 &&
      Math.abs(x * y * z * 16 ** 3 - p.volume) < 1e-6;
    parts.push({ ...box, volume: p.volume, slab, triangles: p.triCount });
  }
  return parts;
};

// Reserve both bearing faces even for redundant braces in a pair.
const vehicleBearings = <T extends ModelAabb>(box: T, parts: T[]) => {
  const lengths = sub3(box.max, box.min);
  const along = axes.find((axis) => lengths[axis] === Math.max(...lengths))!;
  const neighbours = parts.filter((p) => p !== box && touches(p, box));
  const lo = neighbours.find((p) => p.max[along] <= box.min[along] + 1e-7);
  const hi = neighbours.find((p) => p.min[along] >= box.max[along] - 1e-7);
  return lo && hi ? [lo, hi] : [];
};

const reserveVehicleBodies = <T extends ModelAabb & { driver: string; volume: number }>(
  boxes: T[],
) => {
  const required = new Set<T>();
  const drivers = new Map<string, typeof boxes>();
  for (const box of boxes) {
    const list = drivers.get(box.driver) ?? [];
    list.push(box);
    drivers.set(box.driver, list);
  }
  // Preserve all six endpoints of each occupied driver and the supports
  // joining them before spending the remaining slots on surface detail.
  const extent = envelope(boxes);
  const reserveBody = (body: typeof boxes) => {
    const bounds = envelope(body);
    for (const axis of axes)
      for (const side of ['min', 'max'] as const)
        required.add(
          body.find(
            (p) =>
              Math.abs(p[side][axis] - bounds[side][axis]) <=
              (extent.max[axis] - extent.min[axis]) * VEHICLE_ENDPOINT_RATIO,
          )!,
        );
    const major = body[0]!.volume * 0.015;
    for (const island of connectedGroups(body))
      if (island[0]!.volume >= major) required.add(island[0]!);
  };
  drivers.forEach(reserveBody);
  return required;
};

const vehicleGroups = (parts: VehiclePart[], budget: number, owners?: ReadonlySet<string>) => {
  const capacity = Math.floor(budget / 12);
  let groups = parts.map((p) => [p]);
  for (const axis of axes) {
    if (groups.length <= capacity) break;
    groups = joinSlabs(groups, axis);
  }
  if (groups.length <= capacity && !owners) return groups;
  const boxes = groups.map((group) => ({
    ...envelope(group),
    group,
    driver: group[0]!.driver,
    volume: group.reduce((sum, p) => sum + p.volume, 0),
  }));
  boxes.sort(
    (a, b) => b.volume - a.volume || compareText(a.group[0]!.node.id, b.group[0]!.node.id),
  );
  const required = reserveVehicleBodies(boxes);
  const spans = new Set<VehiclePart>();
  for (const box of boxes) {
    if (boxes.some((other) => other.driver !== box.driver && touches(other, box)))
      required.add(box);
    const contacts = vehicleBearings(box, boxes);
    if (contacts.length || box.group.some((p) => owners?.has(p.node.id))) {
      for (const p of box.group) spans.add(p);
      required.add(box);
      for (const contact of contacts) required.add(contact);
    }
  }
  return allocateVehicle(
    boxes.map((b) => b.group),
    new Set([...required].map((b) => b.group)),
    capacity,
    !!owners,
    spans,
  );
};

const allocateVehicle = (
  groups: VehiclePart[][],
  required: Set<VehiclePart[]>,
  capacity: number,
  textured: boolean,
  spans: Set<VehiclePart>,
) => {
  const selected: VehiclePart[][] = [];
  let free = capacity - required.size;
  for (const group of groups) {
    if (!required.has(group)) {
      if (free <= 0) continue;
      free--;
    }
    // Reserve the block first. Only the extra exposed faces cost more for a textured stack.
    const extra = Math.max(0, Math.ceil(group.reduce((sum, p) => sum + p.triangles, 0) / 12) - 1);
    if (textured && group.length > 1 && extra <= free) {
      selected.push(...group.map((p) => [p]));
      free -= extra;
    } else selected.push(group);
  }
  if (required.size > capacity) compactVehicle(selected, groups, required, spans, capacity);
  return selected;
};

const compactVehicle = (
  selected: VehiclePart[][],
  groups: VehiclePart[][],
  required: ReadonlySet<VehiclePart[]>,
  spans: ReadonlySet<VehiclePart>,
  capacity: number,
) => {
  // Thin trim between two selected surfaces must participate in the contact merge.
  for (const g of groups) {
    if (required.has(g)) continue;
    const near = selected.filter(
      (q) => q[0]!.driver === g[0]!.driver && touches(envelope(q), envelope(g)),
    );
    if (near.length >= 2) selected.push(g);
  }
  while (selected.length > capacity) {
    const joined = mergeContact(
      selected,
      undefined,
      (a, b) =>
        a[0]!.slab &&
        area(envelope([...a, ...b])) <= [...a, ...b].reduce((sum, p) => sum + area(p), 0) &&
        a[0]!.driver === b[0]!.driver &&
        ![...a, ...b].some((p) => spans.has(p)),
    );
    if (!joined) break;
  }
};

const middleVehicle = (a: LodAnalysis, owners: ReadonlySet<string>, budget: number) => {
  const parts = vehicleParts(a);
  for (const p of parts) if (owners.has(p.node.id)) p.slab = false;
  return texturedGroups(vehicleGroups(parts, budget, owners), a.worlds);
};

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
  if (a.anchors.size)
    for (const id of kept) {
      budget -= parts.get(id)!.triCount;
      if (budget < 0) kept.delete(id);
    }
  for (const id of required) kept.add(id);
  if (owners || !omitted.length) return kept;
  // A pruned connector only joins parts within its own rigid frame.
  for (const group of connectedGroups(
    a.details,
    0,
    (p, q) => p.driver === q.driver && touches(p, q),
  )) {
    if (group.some((p) => kept.has(p.node.id))) continue;
    const ids = new Set(group.map((p) => p.node.id));
    const part = omitted.find((p) => ids.has(p.id));
    if (part) kept.add(part.id);
  }
  return kept;
};

// A short trim plate may go, but never open a new gap through a supporting post.
const reduceDetails = (groups: Detail[][], kept: Set<string>) => {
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
  return mergeContact(groups, supports, (a, b) => a[0]!.driver === b[0]!.driver);
};

const appendDetails = (ctx: Lod2Ctx, groups: Detail[][], simplify: boolean) => {
  const skin: ModelLod2Mesh['skin'] = { jointIds: [], joints: [] };
  for (const group of groups) {
    const { node } = group[0]!;
    if (group.length > 1 || (simplify && node.kind === 'cylinder'))
      boxFaces(ctx, envelope(group), regionColor(ctx, group));
    else appendLod2Prims(ctx, node, ctx.worlds.get(node.id)!);
    const part = group[0]!;
    const joint = group.length > 1 && part.driver ? part.driver : part.binding;
    if (joint) bindFarVertices(ctx, skin, joint);
  }
  return skin.joints.length ? skin : undefined;
};

// Exact geometry first, then same-frame contact merges. When the drivers
// alone need more faces than fit, spend walls on their separate outlines.
function* detailPlans(
  doc: ProjectDocument,
  a: LodAnalysis,
  groups: Detail[][],
  kept: Set<string>,
  budget: number,
  vehicle: boolean,
) {
  yield undefined;
  if (vehicle) return;
  while (reduceDetails(groups, kept)) yield undefined;
  if (!a.anchors.size) return;
  const parts: Region[] = [];
  for (const group of groups)
    for (const part of group) {
      const joint = doc.scene.nodes[part.driver || part.binding!];
      if (joint?.kind !== 'bone') return;
      parts.push({ ...part, joint, binding: joint.id });
    }
  const outlines = figureGroups(parts, 2);
  for (const reach of [0, ...reaches]) yield figureFaces(doc, outlines, budget, reach, a.worlds);
}

/** Supply baked silhouettes in coverage preference order. */
export function* modelLod2Candidates(
  document: ProjectDocument,
  lod: typeof MODEL_LOD,
  a: LodAnalysis,
  figure: ProjectedFigure | undefined,
): Generator<ModelLod2Mesh | { required: number; budget: number; missing?: string }> {
  const target = Math.min(Math.floor(a.lod0TriCount * lod.targetLod1Ratio), lod.maxLod2Triangles);
  const vehicle = isVehicle(lod) ? vehicleGroups(vehicleParts(a), lod.maxLod2Triangles) : undefined;
  const regions = figure?.parts;
  const parts = regions ?? vehicle?.flat();
  const kept = parts ? new Set(parts.map((p) => p.node.id)) : detailSelection(a, target);
  const groups =
    vehicle ?? (regions ? [] : a.details.filter((p) => kept.has(p.node.id)).map((p) => [p]));
  const budget = regions && !('enforceLods' in lod) ? target : lod.maxLod2Triangles;
  const rasters: Lod2Ctx['rasters'] = new Map();
  const colorsCache: Lod2Ctx['colorsCache'] = new Map();
  const plans = figure
    ? farFigure(document, figure, budget, 'enforceLods' in lod, a.worlds)
    : detailPlans(document, a, groups, kept, budget, !!vehicle);
  let excess: { required: number; budget: number; missing?: string } | undefined;
  for (const plan of plans) {
    const opts = lodGeometryOptions(
      compileOpaqueCubeFaceOcclusion(retainedPartsDocument(document, kept)),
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
      indices: [],
    };
    const skin = plan
      ? appendFigure(ctx, plan, budget)
      : appendDetails(ctx, groups, !!vehicle && a.lod0TriCount > budget);
    const { positions, normals, colors, indices } = ctx;
    const required = indices.length / 3;
    if (required > budget) {
      excess = { required, budget, missing: ctx.missing };
      continue;
    }
    yield { skin, positions, normals, colors, indices, twoSided: !!plan };
    if (!figure) return;
  }
  if (excess) yield excess;
}
