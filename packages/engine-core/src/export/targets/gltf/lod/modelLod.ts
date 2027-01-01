import { faceTexelToLocal } from '../../../../model/faceTexel';
import {
  lod1Allowance,
  MODEL_LOD,
  type LodMandatory,
  type ModelBudget,
} from '../../../../model/compiled';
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
import { compileOpaqueCubeFaceOcclusion } from '../../../occlusion/cube';
import { createFaceOpacityCheck } from '../../../../textures/faceOpacity';
import type { GltfPrimitiveData } from '../contract';
import type { GltfGeometryOptions } from '../mesh/binary';
import { linearToSrgbByte } from '../../../../textures/colorSpace';
import { resolveLod2FaceColor, type FaceColor, type FaceSource } from './lodMat';
import {
  computeModelBoundsAndPartSizes,
  collectLodTextures,
  filterLodAnims,
  lodGeometryOptions,
  retainedDetails,
  MODEL_LOD_DISTANCES,
  type ModelBoundsAnalysis,
  type ModelLod2Mesh,
  type LodChart,
} from './modelLodShell';
import { obbsTouchWithin } from '../../../../audit/model/shearedBox';
import { worldAabbFromBasis } from '../../../../math/obb';
import { IDENTITY_WORLD, type WorldPose } from '../../../../animation/worldPose';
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
  dot3,
  length3,
  cross3,
  isIdentityRotation,
  isIdentityScale,
} from '../../../../math/vec3';

const BONE_DROP = 0.55;

interface SurfaceSample extends Pick<FaceColor, 'paint'> {
  rgb: Vec3;
  emits: boolean;
  chart?: Omit<LodChart, 'start'>;
}
interface Lod2Ctx {
  doc: ProjectDocument;
  worlds: ReadonlyMap<string, Mat4>;
  opts: GltfGeometryOptions;
  rasters: Map<string, FaceSource | null>;
  colorsCache: Map<string, FaceColor>;
  positions: number[];
  normals: number[];
  colors: number[];
  charts: LodChart[];
  patches: LodAnalysis['patches'];
  emission: number[];
  paint: FaceColor['paint'][];
  surfaces: Map<string, ReturnType<typeof lod2PartPrims>>;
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
type Patch = NonNullable<Extract<SceneNode, { kind: 'locator' }>['patch']>;
const paintedParts = (doc: ProjectDocument) => {
  const patches = new Map<string, Patch[]>();
  for (const node of Object.values(doc.scene.nodes)) {
    if (node.kind !== 'locator' || !node.patch || !node.transform.scale[0]) continue;
    const { slot, second } = node.patch;
    const id = slot
      .split('/')
      .slice(0, second ? -2 : -1)
      .join('/');
    patches.set(id, [...(patches.get(id) ?? []), node.patch]);
  }
  return patches;
};
export interface LodAnalysis extends ModelBoundsAnalysis {
  patches: ReturnType<typeof paintedParts>;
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
  const analysis = { ...bounds, animated, regions, details, anchors, patches: paintedParts(doc) };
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
    selected.set(node.id, { ...node, bounds: { from, to }, inflate: [0, 0, 0] });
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
const visibleMasses = (parts: Region[], tier: 1 | 2, reach: number) => {
  const scale = pixelsPerMeter(tier);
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

// A broad plane can be the only provider of an outer wall even if
// another part projects to the same pixel along its short axis.
const outerPlane = (owner: Region, axis: number) => {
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

const figureOutline = (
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
  for (const { parts } of figureGroups(ordered, 1)) {
    required.add(parts[0]!.node.id);
    reservePeaks(parts, required, peaks);
    for (const p of parts) {
      protectedBones.add(p.joint.id);
      if (p.min[1] === floor) required.add(p.node.id);
    }
  }
  return { ordered, required, peaks };
};

interface Projection {
  samples: { poses: ReadonlyMap<string, WorldPose> }[];
  capacity: number;
  project: (joint: string, vertices: Vec3[], tier?: 1 | 2) => { ends: number[]; score: number };
}
interface ProjectedFigure extends Projection {
  parts: Region[];
}

interface ContactShape {
  id: string;
  joint: string;
  driver: string;
  center: Vec3;
  ax: Vec3;
  ay: Vec3;
  az: Vec3;
}

// Rebuild the box in its own axes from the vertices actually referenced by
// the retained faces. A one-sided panel must not occupy its discarded depth.
const contactShape = (
  id: string,
  joint: string,
  driver: string,
  points: Vec3[],
  local: (p: Vec3) => Vec3,
): ContactShape => {
  const { min, max } = partBounds(points);
  const center = local(scale3(add3(min, max), 0.5));
  const start = local(min);
  const edge = (i: number) => {
    const p: [number, number, number] = [...min];
    p[i] = max[i]!;
    return scale3(sub3(local(p), start), 0.5);
  };
  return { id, joint, driver, center, ax: edge(0), ay: edge(1), az: edge(2) };
};

type Links = Map<string, string[]>;
// A basis vector is a half edge. Keep flush contacts through inverse-bind rounding.
const half: Vec3 = [1 + 1e-7, 1 + 1e-7, 1 + 1e-7];
// Reuse one set of world vectors per part throughout the sweep. Neither
// the rigid links nor the sampled pair results retain these scratch boxes.
const contactBox = (shape: ContactShape) => {
  const copy = (v: Vec3): [number, number, number] => [...v];
  const obb = {
    center: copy(shape.center),
    ax: copy(shape.ax),
    ay: copy(shape.ay),
    az: copy(shape.az),
    half,
    ...worldAabbFromBasis(shape.center, shape.ax, shape.ay, shape.az, half),
  };
  return { shape, id: shape.id, joint: shape.joint, obb, min: obb.aabbMin, max: obb.aabbMax };
};
const poseContact = (box: ReturnType<typeof contactBox>, pose: WorldPose) => {
  const { shape, obb } = box;
  const { linear, pos } = pose;
  for (const i of axes) {
    const x = linear[i],
      y = linear[i + 3]!,
      z = linear[i + 6]!;
    const project = (v: Vec3) => x * v[0] + y * v[1] + z * v[2];
    obb.center[i] = pos[i] + project(shape.center);
    obb.ax[i] = project(shape.ax);
    obb.ay[i] = project(shape.ay);
    obb.az[i] = project(shape.az);
  }
  const bounds = worldAabbFromBasis(obb.center, obb.ax, obb.ay, obb.az, half);
  box.min = obb.aabbMin = bounds.aabbMin;
  box.max = obb.aabbMax = bounds.aabbMax;
};

// Refits retain the same shape object for every unchanged part. A pair's
// SAT result at a sample is independent of the proposed spanning forest.
const sampledContacts = (samples: Projection['samples']) => {
  const pairs = new WeakMap<ContactShape, WeakMap<ContactShape, Int8Array>>();
  return (
    index: number,
    left: ReturnType<typeof contactBox>,
    right: ReturnType<typeof contactBox>,
  ) => {
    const a = left.shape,
      b = right.shape;
    let row = pairs.get(a);
    if (!row) pairs.set(a, (row = new WeakMap()));
    let hits = row.get(b);
    if (!hits) row.set(b, (hits = new Int8Array(samples.length)));
    if (!hits[index]) hits[index] = obbsTouchWithin(left.obb, right.obb, 0) ? 1 : -1;
    return hits[index] === 1;
  };
};
const jointRuns = (boxes: ReturnType<typeof contactBox>[], sorted: number[]) => {
  const size = boxes.length;
  // Rigid contacts are already resolved. Jump over a whole run of
  // boxes on the same joint without changing the order of crossing edges.
  const nextJoint = new Int32Array(size);
  for (let k = size - 1; k >= 0; k--)
    nextJoint[k] =
      k + 1 < size && boxes[sorted[k]!]!.joint === boxes[sorted[k + 1]!]!.joint
        ? nextJoint[k + 1]!
        : k + 1;
  return nextJoint;
};

const crossingEdges = (
  boxes: ReturnType<typeof contactBox>[],
  roots: number[],
  sorted: number[],
  poses: ReadonlyMap<string, WorldPose>,
  index: number,
  touchesAt: ReturnType<typeof sampledContacts>,
) => {
  const size = boxes.length;
  for (const box of boxes) poseContact(box, poses.get(box.joint) ?? IDENTITY_WORLD);
  sorted.sort((i, j) => boxes[i]!.min[0] - boxes[j]!.min[0]);
  const nextJoint = jointRuns(boxes, sorted);
  const pairs: number[] = [];
  const deferred: number[] = [];
  const parent = roots.slice();
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i]!;
    return i;
  };
  const connectPair = (i: number, j: number) => {
    const u = root(i),
      v = root(j);
    if (u === v || !touchesAt(index, boxes[i]!, boxes[j]!)) return;
    parent[v] = u;
    pairs.push(Math.min(i, j) * size + Math.max(i, j));
  };
  for (let k = 0; k < size; k++) {
    const i = sorted[k]!,
      a = boxes[i]!;
    for (let l = nextJoint[k]!; l < size; l++) {
      const j = sorted[l]!,
        b = boxes[j]!;
      if (a.max[0] < b.min[0]) break;
      if (a.joint === b.joint) {
        l = nextJoint[l]! - 1;
        continue;
      }
      if (a.max[1] < b.min[1] || a.min[1] > b.max[1] || a.max[2] < b.min[2] || a.min[2] > b.max[2])
        continue;
      if (a.shape.driver === b.shape.driver) connectPair(i, j);
      else deferred.push(i * size + j);
    }
  }
  // Complete each chain's spanning forest before accepting cross-chain
  // contacts. Touching boots must not bypass a missing shin.
  for (const pair of deferred) connectPair(Math.floor(pair / size), pair % size);
  return pairs.sort((a, b) => a - b);
};

// Collect contacts in the joint frame once. Only cross-frame edges can
// vary with a pose. Key the graph by those edges before copying adjacency.
const contactGraph = (
  shapes: ContactShape[],
  samples: Projection['samples'],
  touchesAt: ReturnType<typeof sampledContacts>,
) => {
  const rigid: Links = new Map(shapes.map((s) => [s.id, []]));
  const link = (links: Links, a: string, b: string) => {
    links.get(a)!.push(b);
    links.get(b)!.push(a);
  };
  const local = shapes.map(contactBox);
  for (const [i, j] of neighbours(
    local,
    0,
    (a, b) => a.joint === b.joint && obbsTouchWithin(a.obb, b.obb, 0),
  ))
    link(rigid, local[i]!.id, local[j]!.id);
  const size = shapes.length;
  const labels = components(rigid, new Set(rigid.keys()));
  const ids = new Map(shapes.map((s, i) => [s.id, i]));
  const roots = shapes.map((s) => ids.get(labels.get(s.id) ?? s.id)!);
  const sorted = shapes.map((_, i) => i);
  const edges = (index: number) =>
    crossingEdges(local, roots, sorted, samples[index]!.poses, index, touchesAt);
  const adjacency = (pairs: number[], internal: boolean) => {
    const links: Links = new Map();
    for (const [id, neighbors] of rigid) links.set(id, neighbors.slice());
    for (const pair of pairs) {
      const a = shapes[Math.floor(pair / size)]!,
        b = shapes[pair % size]!;
      if (!internal || a.driver === b.driver) link(links, a.id, b.id);
    }
    return links;
  };
  return { rigid, edges, adjacency };
};

// The same joint can hold two disconnected pieces. Compare components of
// retained geometry in each pose, including contacts across different joints.
const components = <T>(links: ReadonlyMap<T, T[]>, kept: ReadonlySet<T>) => {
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

// Grow from all already connected retained parts before buying a new link.
const connect = (links: Links, keep: Set<string>, root: string, remaining: Set<string>) => {
  const prev = new Map<string, string>();
  const queue = [root];
  const seen = new Set(queue);
  for (const id of queue) {
    for (const next of links.get(id) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      prev.set(next, id);
      queue.push(next);
      if (!remaining.delete(next)) continue;
      for (let p = id; p !== root; p = prev.get(p)!) keep.add(p);
      if (!remaining.size) return;
    }
  }
};

const joinComponents = (links: Links, labels: Map<string, string>, keep: Set<string>) => {
  const reduced = components(links, keep);
  const bySource = new Map<string, Set<string>>();
  for (const id of reduced.values()) {
    const label = labels.get(id)!;
    const roots = bySource.get(label) ?? new Set<string>();
    roots.add(id);
    bySource.set(label, roots);
  }
  for (const roots of bySource.values()) {
    if (roots.size === 1) continue;
    const root = roots.values().next().value!;
    roots.delete(root);
    connect(links, keep, root, roots);
  }
};

interface ContactSample {
  constraints: {
    internal: boolean;
    links: Links;
    labels: Map<string, string>;
  }[];
  poses: number[];
}
const matchesPose = (
  kept: ReadonlySet<string>,
  { poses, constraints }: ContactSample,
  changed: ReturnType<typeof contactGraph>,
) => {
  const checks = constraints.map(({ internal, labels }) => {
    const roots = new Map<string, string>();
    for (const id of kept) if (!roots.has(labels.get(id)!)) roots.set(labels.get(id)!, id);
    return (pairs: number[]) => {
      const reduced = components(changed.adjacency(pairs, internal), kept);
      for (const id of kept) if (roots.get(labels.get(id)!) !== reduced.get(id)) return false;
      return true;
    };
  });
  const seen = new Set<string>();
  for (const pose of poses) {
    const pairs = changed.edges(pose);
    const key = pairs.join();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!checks.every((check) => check(pairs))) return false;
  }
  return true;
};

const figureContacts = (shapes: Map<string, ContactShape>, samples: Projection['samples']) => {
  const source = [...shapes.values()];
  const all = new Set(shapes.keys());
  const touchesAt = sampledContacts(samples);
  const original = contactGraph(source, samples, touchesAt);
  const graphs = new Map<string, ContactSample>();
  const modes = new Set(source.map((p) => p.driver)).size > 1 ? [true, false] : [false];
  for (const index of samples.keys()) {
    const pairs = original.edges(index);
    const key = pairs.join();
    const graph = graphs.get(key);
    if (graph) graph.poses.push(index);
    else {
      const constraints = modes.map((internal) => {
        const links = original.adjacency(pairs, internal);
        return { internal, links, labels: components(links, all) };
      });
      graphs.set(key, { constraints, poses: [index] });
    }
  }
  const reserve = (keep: Set<string>) => {
    let size;
    do {
      size = keep.size;
      for (const { constraints } of graphs.values())
        for (const { links, labels } of constraints) joinComponents(links, labels, keep);
    } while (size !== keep.size);
    return keep;
  };
  const matches = (selected: Map<string, ContactShape>) => {
    const kept = new Set(selected.keys());
    const changed = contactGraph([...selected.values()], samples, touchesAt);
    for (const sample of graphs.values()) if (!matchesPose(kept, sample, changed)) return false;
    return true;
  };
  return { reserve, matches, rigid: original.rigid, graphs, samples };
};

const rootOf = (parent: number[], i: number) => {
  while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
  return i;
};

type Contact = ReturnType<typeof contactBox>;
type Agreed = ReadonlyMap<string, string>;

// A pair of boxes is one number, so that a pose with many contacts stays small.
const pairOf = (boxes: readonly Contact[], i: number, j: number) => i * boxes.length + j;
const endsOf = (boxes: readonly Contact[], pair: number) =>
  [Math.floor(pair / boxes.length), pair % boxes.length] as const;

// Every touching pair across joints in the present pose, not a spanning forest: any of
// them may bypass a left out group. Boxes far from the other joint are not compared.
const crossingPairs = (boxes: readonly Contact[], joints: readonly number[][]) => {
  const pairs: number[] = [];
  const posed = joints.map((ids) => ({ ids, bounds: envelope(ids.map((i) => boxes[i]!)) }));
  const compare = (a: (typeof posed)[number], b: (typeof posed)[number]) => {
    if (!touches(a.bounds, b.bounds)) return;
    const near = b.ids.filter((j) => touches(a.bounds, boxes[j]!));
    for (const i of a.ids.filter((i) => touches(boxes[i]!, b.bounds)))
      for (const j of near)
        if (obbsTouchWithin(boxes[i]!.obb, boxes[j]!.obb, 0)) pairs.push(pairOf(boxes, i, j));
  };
  for (const [k, a] of posed.entries()) for (const b of posed.slice(k + 1)) compare(a, b);
  return pairs;
};

// A group has a source label only when all its parts agree on one.
const agreedLabels = (groups: ReadonlyMap<string, Region[]>, labels: Agreed): Agreed =>
  new Map(
    [...groups].flatMap(([key, group]) => {
      const [label, ...others] = new Set(group.map((p) => labels.get(p.node.id)!));
      return others.length ? [] : [[key, label!] as const];
    }),
  );

const widestContacts = (
  groups: ReadonlyMap<string, Region[]>,
  boxes: readonly Contact[],
  { graphs, samples }: ReturnType<typeof figureContacts>,
) => {
  const joints = new Map<string, number[]>();
  for (const [i, { joint }] of boxes.entries())
    joints.set(joint, [...(joints.get(joint) ?? []), i]);
  const inside = (pair: number) => {
    const [i, j] = endsOf(boxes, pair);
    return boxes[i]!.shape.driver === boxes[j]!.shape.driver;
  };
  return [...graphs.values()].flatMap(({ poses, constraints }) => {
    const distinct = new Map<string, number[]>();
    for (const pose of poses) {
      for (const box of boxes)
        poseContact(box, samples[pose]!.poses.get(box.joint) ?? IDENTITY_WORLD);
      const pairs = crossingPairs(boxes, [...joints.values()]);
      distinct.set(pairs.join(), pairs);
    }
    return constraints.flatMap(({ internal, labels }) => {
      const agreed = agreedLabels(groups, labels);
      return Array.from(distinct.values(), (pairs) => ({
        agreed,
        pairs: internal ? pairs.filter(inside) : pairs,
      }));
    });
  });
};

const joinBoxes = (
  boxes: readonly Contact[],
  parent: number[],
  pairs: readonly number[],
  without: string,
) => {
  for (const pair of pairs) {
    const [i, j] = endsOf(boxes, pair);
    if (boxes[i]!.id !== without && boxes[j]!.id !== without)
      parent[rootOf(parent, i)] = rootOf(parent, j);
  }
  return parent;
};

// Whether two wanted boxes of one source label stand in different parts.
const labelSplits = (
  boxes: readonly Contact[],
  parent: number[],
  agreed: Agreed,
  wanted: ReadonlySet<string>,
) => {
  const roots = new Map<string, number>();
  return boxes.some(({ id }, i) => {
    const label = wanted.has(id) ? agreed.get(id) : undefined;
    if (label === undefined) return false;
    const root = rootOf(parent, i);
    if (!roots.has(label)) roots.set(label, root);
    return roots.get(label) !== root;
  });
};

// Groups without which two needed groups come apart, although every other group offers
// its widest boxes. No merge of the remaining parts can do better.
const linkingGroups = (
  groups: ReadonlyMap<string, Region[]>,
  widest: ReadonlyMap<string, ContactShape[]>,
  figure: ReturnType<typeof figureContacts>,
  needed: ReadonlySet<string>,
) => {
  const boxes = [...widest].flatMap(([key, shapes]) =>
    shapes.map((shape) => contactBox({ ...shape, id: key })),
  );
  const rigid = Array.from(
    neighbours(boxes, 0, (a, b) => a.joint === b.joint && obbsTouchWithin(a.obb, b.obb, 0)),
    ([i, j]) => pairOf(boxes, i, j),
  );
  const contacts = widestContacts(groups, boxes, figure);
  const wanted = new Set(needed);
  const essential = (without: string) => {
    const still = joinBoxes(boxes, [...boxes.keys()], rigid, without);
    return contacts.some(({ agreed, pairs }) =>
      labelSplits(boxes, joinBoxes(boxes, still.slice(), pairs, without), agreed, wanted),
    );
  };
  let found;
  do {
    found = wanted.size;
    for (const key of widest.keys()) if (!wanted.has(key) && essential(key)) wanted.add(key);
  } while (found !== wanted.size);
  return wanted;
};

// A primitive is one convex chart. Carry its corner weights through the
// rest-space cuts so the final atlas and the budget use the same polygons.
interface Corner {
  point: Vec3;
  weights: number[];
}

const splitPolygon = (polygon: Corner[], origin: Vec3, inward: Vec3) => {
  const inside: Corner[] = [],
    outside: Corner[] = [];
  const distance = (p: Corner) => {
    const d = dot3(sub3(p.point, origin), inward);
    return Math.abs(d) < 1e-10 ? 0 : d;
  };
  let prev = polygon[polygon.length - 1]!;
  let a = distance(prev);
  for (const next of polygon) {
    const b = distance(next);
    if (a * b < 0) {
      const t = a / (a - b);
      const cut = {
        point: add3(prev.point, scale3(sub3(next.point, prev.point), t)),
        weights: prev.weights.map((w, i) => w + t * (next.weights[i]! - w)),
      };
      inside.push(cut);
      outside.push(cut);
    }
    if (b >= 0) inside.push(next);
    if (b <= 0) outside.push(next);
    prev = next;
    a = b;
  }
  return { inside, outside };
};

const restFace = (prim: GltfPrimitiveData, world: Mat4, id: string, index: number) => {
  const points = Array.from({ length: prim.positions.length / 3 }, (_, i) =>
    transformPointMat4(world, [
      prim.positions[3 * i]!,
      prim.positions[3 * i + 1]!,
      prim.positions[3 * i + 2]!,
    ]),
  );
  const origin = points[0]!;
  const n = cross3(sub3(points[1]!, origin), sub3(points[2]!, origin));
  const normal = scale3(n, 1 / length3(n));
  const plane = [...normal, dot3(origin, normal)].map((x) => Math.round(x * 1e7)).join();
  return {
    id,
    index,
    points,
    normal,
    plane,
    area: surfaceArea(prim, world),
    ...partBounds(points),
  };
};

type RestFace = ReturnType<typeof restFace>;

const cutPolygon = (polygon: Corner[], cover: RestFace) => {
  let remainder = polygon;
  const pieces: Corner[][] = [];
  for (const [i, p] of cover.points.entries()) {
    const edge = sub3(cover.points[(i + 1) % cover.points.length]!, p);
    const { inside, outside } = splitPolygon(remainder, p, cross3(cover.normal, edge));
    if (inside.length < 3) return [polygon];
    if (outside.length >= 3) pieces.push(outside);
    remainder = inside;
  }
  return pieces;
};

const fragment = (prim: GltfPrimitiveData, polygon: Corner[]): GltfPrimitiveData => {
  const interpolate = (data: ArrayLike<number>, width: number) =>
    polygon.flatMap(({ weights }) =>
      Array.from({ length: width }, (_, j) =>
        weights.reduce((s, w, i) => s + w * (data[i * width + j]! - data[j]!), data[j]!),
      ),
    );
  return {
    ...prim,
    positions: interpolate(prim.positions, 3),
    normals: interpolate(prim.normals, 3),
    uvs: prim.uvs && interpolate(prim.uvs, 2),
    indices: polygon.slice(2).flatMap((_, i) => [0, i + 1, i + 2]),
  };
};

// Only a closed opaque solid on the same joint can hide a face throughout motion.
const buriedFace = (face: RestFace, bodies: RestFace[][]) =>
  bodies.some((body) =>
    body.every(
      (side) =>
        side.plane !== face.plane &&
        face.points.every((p) => dot3(sub3(p, side.points[0]!), side.normal) <= 1e-10),
    ),
  );

type RestPart = {
  node: SceneNode;
  faces: RestFace[];
  solid: RestFace[] | undefined;
};
const nearbyBodies = (parts: RestPart[]) => {
  const bodies = new Map<string, RestFace[][]>();
  const addBody = (i: number, j: number) => {
    const { node } = parts[i]!,
      other = parts[j]!;
    if (!other.solid || node.parentId !== other.node.parentId) return;
    const row = bodies.get(node.id) ?? [];
    row.push(other.solid);
    bodies.set(node.id, row);
  };
  for (const [i, j] of neighbours(
    parts.map((p) => envelope(p.faces)),
    0,
    touches,
  )) {
    addBody(i, j);
    addBody(j, i);
  }
  return bodies;
};

const clipFaces = (parts: RestPart[]) => {
  const bodies = nearbyBodies(parts);
  // Sweep in space, then apply cuts in stable area order. Smaller faces
  // own the overlap, including when two faces belong to one part.
  const faces = parts.flatMap((p) => p.faces).sort((a, b) => a.area - b.area);
  const covers = new Map<number, number[]>();
  for (const [i, j] of neighbours(faces, 0, (a, b) => a.plane === b.plane && touches(a, b))) {
    const index = Math.max(i, j);
    const row = covers.get(index) ?? [];
    row.push(Math.min(i, j));
    covers.set(index, row);
  }
  const cuts = new Map<string, Map<number, Corner[][]>>();
  for (const [index, face] of faces.entries()) {
    let pieces: Corner[][] | undefined = buriedFace(face, bodies.get(face.id) ?? [])
      ? []
      : undefined;
    for (const i of covers.get(index)?.sort((a, b) => a - b) ?? []) {
      const other = faces[i]!;
      const original = pieces ?? [
        face.points.map((point, i) => ({
          point,
          weights: face.points.map((_, j) => Number(i === j)),
        })),
      ];
      const next: Corner[][] = original.flatMap((p) => cutPolygon(p, other));
      if (next.length !== original.length || next.some((p, i) => p !== original[i])) pieces = next;
    }
    if (pieces) {
      const row = cuts.get(face.id) ?? new Map<number, Corner[][]>();
      row.set(face.index, pieces);
      cuts.set(face.id, row);
    }
  }
  return (id: string, prims: GltfPrimitiveData[]) => {
    const row = cuts.get(id);
    return row
      ? prims.flatMap((p, i) => row.get(i)?.map((poly) => fragment(p, poly)) ?? [p])
      : prims;
  };
};

const projectedGeometry = (
  worlds: ModelBoundsAnalysis['worlds'],
  project: ProjectedFigure['project'],
  parts: Region[],
) => {
  const drivers = new Map(parts.map((p) => [p.node.id, p.driver]));
  return (node: SceneNode, prims: GltfPrimitiveData[]) => {
    const triangles = prims.reduce((n, p) => n + p.indices.length / 3, 0);
    if (!triangles) return { triangles, ends: [], shape: undefined };
    const joint = node.parentId!;
    const inverse = invertAffineMat4(worlds.get(joint)!);
    const world = worlds.get(node.id)!;
    const local = (p: Vec3) =>
      scale3(transformPointMat4(inverse, transformPointMat4(world, p)), 16);
    const points: Vec3[] = [];
    for (const { indices, positions } of prims)
      for (const i of new Set(Array.from(indices)))
        points.push([positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!]);
    const shape = contactShape(node.id, joint, drivers.get(node.id)!, points, local);
    return { triangles, ends: project(joint, points.map(local)).ends, shape };
  };
};

const prepareFigurePart = (
  doc: ProjectDocument,
  worlds: ModelBoundsAnalysis['worlds'],
  geometry: ReturnType<typeof projectedGeometry>,
  isOpaque: ReturnType<typeof createFaceOpacityCheck>,
) => {
  return (node: SceneNode, opts: GltfGeometryOptions) => {
    const prims = primitiveDataForGltfNode(doc, node, opts);
    const face = (p: GltfPrimitiveData, i: number) => restFace(p, worlds.get(node.id)!, node.id, i);
    const faces = prims.map(face);
    // An occluded cube still encloses its full volume on this joint.
    const hull = opts.cubeFaceOcclusion?.has(node.id)
      ? primitiveDataForGltfNode(doc, node, lodGeometryOptions()).map(face)
      : faces;
    const solid =
      hull.length === 6 &&
      (node.kind === 'cube' || node.kind === 'taper') &&
      CUBE_FACE_DIRECTIONS.every((d) => isOpaque(node.faces[d]))
        ? hull
        : undefined;
    // Many proposals change only a neighbouring part. Pose a cut again
    // only when its referenced vertices or triangle count change.
    const measured = new Map<string, ReturnType<typeof geometry>>();
    const measure = (clip: ReturnType<typeof clipFaces>) => {
      const visible = clip(node.id, prims);
      const key =
        visible === prims ? 'full' : visible.map((p) => p.positions + ':' + p.indices).join('/');
      const shape = measured.get(key) ?? geometry(node, visible);
      measured.set(key, shape);
      return shape;
    };
    return { node, faces, solid, measure, prims };
  };
};

// Recompute visibility for each proposed selection, but lower and pose only
// a changed shape or face mask. Rigid welding leaves the index count intact.
const figureMeasure = (
  doc: ProjectDocument,
  worlds: ModelBoundsAnalysis['worlds'],
  { project, capacity, parts }: ProjectedFigure,
) => {
  const geometry = projectedGeometry(worlds, project, parts);
  const isFaceOpaque = createFaceOpacityCheck(doc);
  const prepare = prepareFigurePart(doc, worlds, geometry, isFaceOpaque);
  const cache = new Map<string, Map<string, ReturnType<typeof prepare>>>();
  return (selected: Map<string, SceneNode>, source = false) => {
    const occ = compileOpaqueCubeFaceOcclusion(retainedPartsDocument(doc, selected), {
      isFaceOpaque,
    });
    const opts = lodGeometryOptions(occ);
    const covered = new Uint8Array(capacity);
    const providers = new Map<string, number[]>();
    const shapesById = new Map<string, ContactShape>();
    let cost = 0;
    const prepared = [];
    for (const node of selected.values()) {
      // A later merge can refit an unchanged group into a fresh node.
      const fit =
        node !== doc.scene.nodes[node.id] && isLodPart(node) && canResize(node)
          ? node.bounds.from + '/' + node.bounds.to
          : '';
      const key = fit + ':' + [...(occ.get(node.id) ?? [])].join();
      const shapes = cache.get(node.id) ?? new Map<string, ReturnType<typeof prepare>>();
      const shape = shapes.get(key) ?? prepare(node, opts);
      shapes.set(key, shape);
      cache.set(node.id, shapes);
      prepared.push(shape);
    }
    const clip = clipFaces(source ? [] : prepared);
    for (const { node, measure } of prepared) {
      const shape = measure(clip);
      if (shape.shape) shapesById.set(node.id, shape.shape);
      cost += shape.triangles;
      providers.set(node.id, shape.ends);
      for (const end of shape.ends) covered[end] = 1;
    }
    return { selected, cost, covered, providers, shapesById, clip, prepared };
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

const paintedFace = (
  doc: ProjectDocument,
  patches: Patch[] | undefined,
  tid: string | null,
  uv: readonly number[],
) => {
  if (!tid || !patches) return [];
  const { width, height } = doc.textures[tid]!;
  return patches.filter(
    ({ texture, rect }) =>
      texture === tid &&
      rect[0] * width >= Math.min(uv[0]!, uv[2]!) &&
      rect[2] * width <= Math.max(uv[0]!, uv[2]!) &&
      rect[1] * height >= Math.min(uv[1]!, uv[3]!) &&
      rect[3] * height <= Math.max(uv[1]!, uv[3]!),
  );
};

const paintedWalls = (doc: ProjectDocument, p: Region, patches: LodAnalysis['patches']) => {
  const { node } = p;
  if (!patches.has(node.id) || node.kind === 'plane') return [];
  return CUBE_FACE_DIRECTIONS.flatMap((face) => {
    const { textureId, uv } = node.faces[face];
    if (!textureId || !uv) return [];
    const { width, height } = doc.textures[textureId]!;
    const point = (u: number, v: number) =>
      faceTexelToLocal(
        face,
        p.min,
        p.max,
        (u * width - uv[0]) / (uv[2] - uv[0]),
        (v * height - uv[1]) / (uv[3] - uv[1]),
      );
    return paintedFace(doc, patches.get(node.id), textureId, uv).map(({ rect }) => ({
      face,
      ...partBounds([point(rect[0], rect[1]), point(rect[2], rect[3])]),
    }));
  });
};

// Clip the solid at the wall before projecting it along a horizontal ray.
// At 45 degrees one unit of depth displaces the shadow by one unit.
const shadow = (wall: Wall, box: ModelAabb, slope: number) => {
  const axis = wallAxis(wall.face);
  const sign = CUBE_FACE_FRAMES[wall.face].normalSign;
  const depth = wallPlane(wall, axis);
  const far = sign * (wallPlane({ ...box, face: wall.face }, axis) - depth);
  if (far < 0) return;
  if (!slope) return box;
  const near = Math.max(0, sign * ((sign > 0 ? box.min : box.max)[axis] - depth));
  const side = axis === 2 ? 0 : 2;
  const min: [number, number, number] = [...box.min],
    max: [number, number, number] = [...box.max];
  min[side] += slope > 0 ? near : -far;
  max[side] += slope > 0 ? far : -near;
  return { min, max };
};

const exposedWalls = (wall: Wall, parts: Region[], owner: Region, slope: number) => {
  const axis = wallAxis(wall.face);
  let pieces: ModelAabb[] = [wall];
  for (const p of parts) {
    if (p === owner || p.max[1] <= wall.min[1] || p.min[1] >= wall.max[1]) continue;
    const block = shadow(wall, p, slope);
    if (block) pieces = pieces.flatMap((piece) => subtractFace(piece, block, axis));
    if (!pieces.length) break;
  }
  return pieces.map((piece) => ({ ...piece, face: wall.face }));
};

// The front counts three times. Each diagonal sees a foreshortened
// contribution from both the front/back and the lateral face.
const frontWeight = 3;
const projectedArea = (wall: Wall, slope: number) => {
  const side = wallAxis(wall.face) === 2 ? 0 : 2;
  const weight = slope ? Math.SQRT1_2 : wall.face === 'north' ? frontWeight : 1;
  return (wall.max[1] - wall.min[1]) * (wall.max[side] - wall.min[side]) * weight;
};

interface FigureSurface {
  colors: Map<CubeFaceDirection, { rgb: number[]; emits: boolean }>;
  walls: { wall: Wall; weight: number; slope: number; painted: boolean }[];
}
type FigureSurfaces = Map<Region, FigureSurface>;

const figureSurfaces = (doc: ProjectDocument, parts: Region[], patches: LodAnalysis['patches']) => {
  const ctx = {
    doc,
    patches,
    rasters: new Map<string, FaceSource | null>(),
    colorsCache: new Map<string, FaceColor>(),
  };
  const sample = (p: Region, face: CubeFaceDirection) => {
    const source = p.node.kind === 'plane' ? undefined : p.node.faces[face];
    const { rgb, emits } = faceColor(ctx, source?.textureId ?? null, source?.uv);
    return { rgb: rgb.map(linearToSrgbByte), emits };
  };
  const surfaces = parts.map((owner) => {
    const colors: FigureSurface['colors'] = new Map(
      vertical.map((face) => [face, sample(owner, face)]),
    );
    const paint = paintedWalls(doc, owner, patches);
    const walls = [...paint, ...vertical.map((face) => ({ ...owner, face }))].flatMap((wall) =>
      (wallAxis(wall.face) === 1 ? [0] : [0, 1, -1]).flatMap((slope) =>
        exposedWalls(wall, parts, owner, slope).map((piece) => ({
          wall: piece,
          slope,
          painted: paint.includes(wall),
          weight: projectedArea(piece, slope),
        })),
      ),
    );
    return [owner, { colors, walls }] as const;
  });
  return new Map(surfaces);
};

const contrast = (a: FigureSurface, b: FigureSurface, face: CubeFaceDirection) => {
  const source = a.colors.get(face)!,
    target = b.colors.get(face)!;
  if (source.emits !== target.emits) return Infinity;
  return Math.sqrt(source.rgb.reduce((sum, c, i) => sum + (c - target.rgb[i]!) ** 2, 0) / 3) / 255;
};

const detailPriority = (surfaces: FigureSurfaces, p: Region) => {
  const surface = surfaces.get(p)!;
  const neighbors = [...surfaces.keys()].filter((q) => q !== p && touches(p, q));
  let score = 0;
  for (const { wall, weight, painted } of surface.walls) {
    if (painted || surface.colors.get(wall.face)!.emits) return Infinity;
    let difference = 0;
    for (const q of neighbors) {
      const overlap = wallOverlap({ min: q.min, max: q.max, face: wall.face }, wall);
      if (overlap)
        difference = Math.max(difference, overlap * contrast(surface, surfaces.get(q)!, wall.face));
    }
    score += weight * difference ** 2;
  }
  return score;
};

// A shallow panel can disappear at almost no cost to its outline. On a
// resolved front patch, count quarter-scale contrast as full contrast.
const panelContrast = (owner: Region, face: CubeFaceDirection, slope: number, weight: number) =>
  !slope &&
  face === 'north' &&
  weight * pixelsPerMeter(1) ** 2 >= frontWeight * 8 ** 2 &&
  (outerPlane(owner, 2) || outerPlane(owner, 1))
    ? 4
    : 1;

// A refit can bury a third part, even one on another driver. Charge the
// covered fraction of each visible patch. Reject changes in emission,
// strong colour substitutions and coverage of most of a painted patch.
const surfaceLoss = (
  surfaces: FigureSurfaces,
  into: Region,
  bounds: ModelAabb,
  keep: ReadonlySet<string>,
) => {
  const target = surfaces.get(into)!;
  let loss = 0;
  for (const [owner, surface] of surfaces) {
    if (owner === into || owner.max[1] < bounds.min[1] || owner.min[1] > bounds.max[1]) continue;
    for (const { wall, slope, painted, weight } of surface.walls) {
      const block = shadow(wall, bounds, slope);
      if (!block) continue;
      const fraction = wallOverlap({ ...block, face: wall.face }, wall);
      if (!fraction) continue;
      const difference = painted ? 1 : contrast(surface, target, wall.face);
      if (!slope && fraction >= 0.5 && difference >= 0.7 && keep.has(owner.node.id))
        return Infinity;
      loss +=
        fraction * weight * (difference * panelContrast(owner, wall.face, slope, weight)) ** 2;
    }
  }
  return loss;
};

const outlineViews = [
  [1, 0],
  [0, 1],
  [Math.SQRT1_2, Math.SQRT1_2],
] as const;
const outlineProjections = outlineViews.map(([x, z]) => {
  const plane = (a: Vec3): Vec3 => [x * a[0] + z * a[2], a[1], 0];
  return {
    weight: z === 0 ? frontWeight : 1,
    project: (b: ModelAabb) => ({ min: plane(b.min), max: plane(b.max) }),
  };
});

// Count only the part of the projected box outside the retained silhouette.
const outlineGain = (p: ModelAabb, retained: ModelAabb[]) => {
  let total = 0;
  for (const { project, weight } of outlineProjections) {
    let gaps = [project(p)];
    for (const q of retained) {
      if (!gaps.length) break;
      if (p.max[1] <= q.min[1] || p.min[1] >= q.max[1]) continue;
      const b = project(q);
      gaps = gaps.flatMap((g) => subtractFace(g, b, 2));
    }
    total += weight * gaps.reduce((n, g) => n + (g.max[0] - g.min[0]) * (g.max[1] - g.min[1]), 0);
  }
  return total;
};

const outlineGrowth = (bounds: ModelAabb, parts: Region[]) => {
  let growth = 0;
  for (const axis of axes) {
    const u = axes[(axis + 1) % 3]!,
      v = axes[(axis + 2) % 3]!;
    const size = (p: ModelAabb) => (p.max[u]! - p.min[u]!) * (p.max[v]! - p.min[v]!);
    let gaps = [bounds];
    for (const part of parts) gaps = gaps.flatMap((gap) => subtractFace(gap, part, axis));
    const excess = gaps.reduce((sum, gap) => sum + size(gap), 0);
    // Beyond a quarter of any wall, tolerate only narrow seams.
    if (excess > size(bounds) * 0.25) {
      const width = Math.max(
        ...gaps.map((gap) => Math.min(gap.max[u] - gap.min[u], gap.max[v] - gap.min[v])),
      );
      if (Math.round(width * pixelsPerMeter(1)) > 8) return Infinity;
      if (width >= 1 / 16) growth += 16 ** 3 * excess;
    }
    growth += excess;
  }
  return growth;
};

const canShareChart = (parts: Region[]) => {
  if (parts.length < 2) return false;
  const { node } = parts[0]!;
  if (node.kind !== 'cube') return false;
  const bounds = envelope(parts);
  const aligned = axes.filter((axis) =>
    parts.every((p) => p.min[axis] === bounds.min[axis] && p.max[axis] === bounds.max[axis]),
  );
  return (
    aligned.length === 2 &&
    parts.every(
      ({ node: other }) =>
        other.kind === 'cube' &&
        other.parentId === node.parentId &&
        CUBE_FACE_DIRECTIONS.every(
          (d) =>
            other.faces[d].textureId === node.faces[d].textureId &&
            String(other.faces[d].uv) === String(node.faces[d].uv),
        ),
    )
  );
};

// Only a straight run in one rigid frame can share its chart across
// unresolved seams. Keep the detached mass and both ends of the run.
const fitChartRuns = (
  parts: Region[],
  plan: ReturnType<ReturnType<typeof figureMeasure>>,
  worlds: ModelBoundsAnalysis['worlds'],
  measure: ReturnType<typeof figureMeasure>,
  valid: (plan: ReturnType<typeof measure>) => boolean,
) => {
  const strip = parts.filter(
    (p) => p.node.kind === 'cube' && plan.selected.get(p.node.id) === p.node,
  );
  const runs = visibleMasses(strip, 1, 1).filter(canShareChart);
  if (!runs.length) return plan;
  const selected = new Map(plan.selected);
  for (const run of runs) for (const part of run) selected.delete(part.node.id);
  const next = measure(new Map([...selected, ...texturedGroups(runs, worlds)]));
  return next.cost < plan.cost && valid(next) ? next : plan;
};

const wallDirection = ({ normals }: GltfPrimitiveData) => {
  const normal: Vec3 = [normals[0]!, normals[1]!, normals[2]!];
  const alignment = (d: CubeFaceDirection) => dot3(CUBE_FACE_FRAMES[d].normal, normal);
  return CUBE_FACE_DIRECTIONS.reduce((a, b) => (alignment(a) > alignment(b) ? a : b));
};

// Parts that may share one fitted box: a rigid island, joined by any chart run across it.
const shareGroups = (
  ordered: Region[],
  owners: ReadonlySet<string>,
  islands: ReadonlyMap<string, string>,
) => {
  const fitted = new Set(ordered.filter((p) => canFit(p, owners)));
  const shared = new Map(islands);
  for (const run of visibleMasses([...fitted], 1, 1).filter(canShareChart)) {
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

// A box is mandatory only when no plan can lose it: it carries paint, it alone reaches a
// sampled endpoint, or it alone links two such boxes. Parts that may share a box count once.
const mandatoryGeometry = (
  ordered: Region[],
  owners: ReadonlySet<string>,
  islands: ReadonlyMap<string, string>,
  source: ReturnType<ReturnType<typeof figureMeasure>>,
  contacts: ReturnType<typeof figureContacts>,
  measure: ReturnType<typeof figureMeasure>,
  worlds: ModelBoundsAnalysis['worlds'],
): LodMandatory => {
  const groups = shareGroups(ordered, owners, islands);
  const sole = new Set(uncoveredEndpoints(new Set(owners), source).values());
  // Every box a merge could fit a group to: all its parts, in each part's own frame.
  const widest = new Map(
    [...groups].map(([key, group]) => [
      key,
      group.map((lead) =>
        group.length === 1
          ? new Map<string, SceneNode>([[lead.node.id, lead.node]])
          : texturedGroups([[lead, ...group.filter((p) => p !== lead)]], worlds),
      ),
    ]),
  );
  // Walls a box keeps when every other group covers as much of it as a merge ever could.
  const boxWalls = (key: string, box: ReadonlyMap<string, SceneNode>) => {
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
  CUBE_FACE_DIRECTIONS.every((d) => node.faces[d].enabled);

const compactFigure = (
  ordered: Region[],
  islands: ReadonlyMap<string, string>,
  surfaces: FigureSurfaces,
  owners: ReadonlySet<string>,
  budget: number,
  limit: number,
  worlds: ModelBoundsAnalysis['worlds'],
  measure: ReturnType<typeof figureMeasure>,
  covers: (plan: ReturnType<typeof measure>) => boolean,
  keep: Set<string>,
  valid: (plan: ReturnType<typeof measure>) => boolean,
) => {
  const canJoin = (a: Region[], b: Region[]) => {
    const first = a[0]!,
      second = b[0]!;
    return (
      islands.get(first.node.id) === islands.get(second.node.id) &&
      canFit(first, owners) &&
      !owners.has(second.node.id) &&
      a.some((p) => b.some((q) => touches(p, q)))
    );
  };
  // Reuse pair scores only while both groups are unchanged.
  const costs = new Map<Region[], Map<Region[], MergeScore>>();
  const score = (a: ModelAabb, b: ModelAabb, left: Region[], right: Region[]) => {
    let row = costs.get(left);
    if (!row) costs.set(left, (row = new Map()));
    const cached = row.get(right);
    if (cached !== undefined) return cached;
    const bounds = envelope([a, b]);
    // Joining flush layers preserves the outline even at a planted support.
    // Defer any fit that widens a support until other changes are exhausted.
    const growth = outlineGrowth(bounds, [...left, ...right]);
    const shift = Math.max(
      ...axes.map((i) => Math.max(a.min[i] - bounds.min[i], bounds.max[i] - a.max[i])),
    );
    const cost =
      64 * growth +
      256 * outlineGain(bounds, ordered) * Math.min(1, shift * 16) +
      area(bounds) -
      Math.max(area(a), area(b)) +
      64 * surfaceLoss(surfaces, left[0]!, bounds, keep);
    const result = { cost, support: bounds.min[1] === floor && growth > 0 };
    row.set(right, result);
    return result;
  };
  const floor = envelope(ordered).min[1];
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
      if (!mergeContact(next, allow, score)) break;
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

// A run between consecutive snapped edges has identical occupancy in
// every selection. One cell represents the run without changing connectivity.
const outlineCells = (parts: ModelAabb[]) => {
  const bounds = envelope(parts);
  const grid = { min: bounds.min, sides: [0, 1] as const, scale: pixelsPerMeter(1) * 2 };
  const { x1, y1 } = cellRect(grid, bounds);
  const rects = parts.map((p) => cellRect(grid, p));
  const ranks = (values: number[]) =>
    new Map([...new Set(values)].sort((a, b) => a - b).map((v, i) => [v, i]));
  const x = ranks([x1 + 1, ...rects.flatMap((r) => [r.x0, r.x1])]);
  const y = ranks([y1 + 1, ...rects.flatMap((r) => [r.y0, r.y1])]);
  const cells = new Map(
    parts.map((p, i) => {
      const r = rects[i]!;
      return [p, { x0: x.get(r.x0)!, x1: x.get(r.x1)!, y0: y.get(r.y0)!, y1: y.get(r.y1)! }];
    }),
  );
  return { width: x.size - 1, height: y.size - 1, cells };
};

// Flood unoccupied cells from the exterior and every source opening.
// What remains is background that the proposed tier alone exposes.
const exposedCells = (parts: (ModelAabb & { id: string })[], keep: ReadonlySet<string>) => {
  const { width, height, cells } = outlineCells(parts);
  const source = new Uint8Array(width * height);
  const solid = new Uint8Array(source.length);
  for (const part of parts) {
    paintRect(width, source, cells.get(part)!);
    if (keep.has(part.id)) paintRect(width, solid, cells.get(part)!);
  }
  const queue = new Uint32Array(source.length);
  let size = 0;
  for (let i = 0; i < source.length; i++) {
    if (solid[i] || (source[i] && i >= width && i % width)) continue;
    solid[i] = 1;
    queue[size++] = i;
  }
  for (let k = 0; k < size; k++) {
    const i = queue[k]!;
    for (const next of [i - 1, i + 1, i - width, i + width])
      if (solid[next] === 0) {
        solid[next] = 1;
        queue[size++] = next;
      }
  }
  return (part: ModelAabb) => {
    const { x0, x1, y0, y1 } = cells.get(part)!;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++)
        if (!solid[y * width + x]) {
          paintRect(width, solid, cells.get(part)!);
          return true;
        }
    }
    return false;
  };
};

const interiorProviders = (parts: { id: string; box: ModelAabb }[], keep: ReadonlySet<string>) => {
  const needed = new Set<string>();
  for (const { project } of outlineProjections) {
    const projected = parts.map((p) => ({ id: p.id, ...project(p.box) }));
    const retained = projected.filter((p) => keep.has(p.id));
    if (!retained.length || retained.length === parts.length) break;
    const exposes = exposedCells(projected, keep);
    for (const p of projected) if (!keep.has(p.id) && exposes(p)) needed.add(p.id);
  }
  return needed;
};

const reserveOutline = (
  ordered: Region[],
  keep: Set<string>,
  surfaces: FigureSurfaces,
  fixed: Set<string>,
) => {
  // Compare a shallow inset with its front footprint. Its buried sides
  // do not dilute the contrast that earns it a separate chart.
  for (const p of ordered) {
    if (!outerPlane(p, 2)) continue;
    const front = (p.max[0] - p.min[0]) * (p.max[1] - p.min[1]);
    if (detailPriority(surfaces, p) >= front) {
      fixed.add(p.node.id);
      keep.add(p.node.id);
    }
  }
  const projected = ordered.map((p) => ({ id: p.node.id, box: p }));
  for (const id of interiorProviders(projected, keep)) keep.add(id);
  // Reserve a voxel of outline on average, or a patch whose weighted
  // contrast is at least as strong as the entire unweighted part.
  const outline = ordered.filter((p) => keep.has(p.node.id));
  for (const p of ordered)
    if (
      !keep.has(p.node.id) &&
      (outlineGain(p, outline) * 16 ** 2 > 5 || detailPriority(surfaces, p) >= area(p))
    ) {
      keep.add(p.node.id);
      outline.push(p);
    }
};

// A reserved part can become redundant after refitting its neighbours. Omit the least
// telling first, recomputing occlusion, endpoints and contacts after each proposal.
const omitInterior = (
  plan: ReturnType<ReturnType<typeof figureMeasure>>,
  ordered: Region[],
  owners: ReadonlySet<string>,
  surfaces: FigureSurfaces,
  measure: ReturnType<typeof figureMeasure>,
  valid: (plan: ReturnType<typeof measure>) => boolean,
  limit: number,
) => {
  const scores = new Map(ordered.map((p) => [p, detailPriority(surfaces, p)]));
  for (const p of [...ordered].sort((a, b) => scores.get(a)! - scores.get(b)!)) {
    if (plan.cost <= limit) break;
    const id = p.node.id;
    if (!plan.selected.has(id) || owners.has(id)) continue;
    const selected = new Map(plan.selected);
    selected.delete(id);
    const next = measure(selected);
    // The remaining boxes, as fitted: a merged one covers more than its surviving part.
    const rest = [...next.shapesById.values()].map(contactBox);
    if (next.cost < plan.cost && !outlineGain(p, rest) && valid(next)) plan = next;
  }
  return plan;
};

interface FigureSearch {
  ordered: Region[];
  required: Set<string>;
  source: ReturnType<ReturnType<typeof figureMeasure>>;
  surfaces: FigureSurfaces;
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
  const { ordered, required, source, surfaces, owners, islands } = input;
  const { contacts, measure, covers, valid, budget, worlds } = input;
  const compact = (keep: Set<string>, fixed = owners) =>
    compactFigure(
      ordered,
      islands,
      surfaces,
      fixed,
      budget,
      reach,
      worlds,
      measure,
      covers,
      contacts.reserve(keep),
      valid,
    );
  let { keep, alternatives } = reserveEndpoints(required, source);
  const fixed = new Set(owners);
  reserveOutline(ordered, contacts.reserve(keep), surfaces, fixed);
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
    .map((p) => ({ p, score: detailPriority(surfaces, p) }));
  for (const { p } of extras.sort((a, b) => b.score - a.score)) {
    if (plan.cost + 2 > budget) break;
    const next = measure(new Map(plan.selected).set(p.node.id, p.node));
    if (next.cost <= budget && covers(next)) plan = next;
  }
  if (!valid(plan)) plan = mandatory;
  return plan.cost > reach
    ? omitInterior(plan, ordered, owners, surfaces, measure, valid, reach)
    : plan;
};

const middleFigure = (
  doc: ProjectDocument,
  figure: ProjectedFigure,
  patches: LodAnalysis['patches'],
  budget: number,
  lod: Parameters<typeof lod1Allowance>[1],
  protectedBones: Set<string>,
  worlds: ModelBoundsAnalysis['worlds'],
) => {
  const owners = new Set(patches.keys());
  const surfaces = figureSurfaces(doc, figure.parts, patches);
  const { ordered, required, peaks } = figureOutline(figure.parts, owners, protectedBones);
  const measure = figureMeasure(doc, worlds, figure);
  const source = measure(new Map(ordered.map((p) => [p.node.id, p.node])), true);
  const contacts = figureContacts(source.shapesById, figure.samples);
  const islands = components(
    contacts.rigid,
    new Set([...source.shapesById.keys()].filter((id) => !owners.has(id))),
  );
  // Read before peaks join the owners: a reserved tip is a preference, not a proof.
  const needed = mandatoryGeometry(ordered, owners, islands, source, contacts, measure, worlds);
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

const isVehicle = (lod: typeof MODEL_LOD) => 'kind' in lod && lod.kind === 'vehicle';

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
  if (isVehicle(lod))
    return {
      selected: middleVehicle(document, analysis, owners, budget, projection!),
      clip: undefined,
      mandatory: undefined,
    };
  if (analysis.regions)
    return middleFigure(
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
  const protectedBones = collectProtectedBones(document, analysis.animated);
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
  const flat = isVehicle(lod)
    ? new Map<string, string>()
    : pickFlatBones(document.scene.nodes, vis, kept, analysis, protectedBones);
  const nodes: Record<string, SceneNode> = {};
  for (const node of Object.values(document.scene.nodes)) {
    const out = vis.has(node.id) ? remapNode(selected.get(node.id) ?? node, kept, flat) : null;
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

const faceColor = (
  ctx: Pick<Lod2Ctx, 'doc' | 'patches' | 'rasters' | 'colorsCache'>,
  tid: string | null,
  uv?: readonly [number, number, number, number],
  id?: string,
  uvs?: ArrayLike<number>,
): SurfaceSample => ({
  ...resolveLod2FaceColor(ctx.doc, ctx.rasters, ctx.colorsCache, tid, uv),
  chart:
    ctx.patches.size && id && tid && uv && uvs?.length === 8
      ? {
          texture: tid,
          uvs: Array.from(uvs),
          painted: paintedFace(ctx.doc, ctx.patches.get(id), tid, uv).length > 0,
        }
      : undefined,
  emits: !!tid && ctx.doc.textures[tid]?.renderMode === 'emissive',
});

const lod2PartPrims = (
  ctx: Lod2Ctx,
  node: LodPartNode,
): { prims: GltfPrimitiveData[]; rgbs: SurfaceSample[] } => {
  const prims = primitiveDataForGltfNode(ctx.doc, node, ctx.opts);
  if (node.kind === 'plane') {
    const dirs = (['front', 'back'] as const).filter(
      (d) => (d === 'front' || node.sidedness === 'double') && node.faces[d].enabled,
    );
    return {
      prims,
      rgbs: dirs.map((d, i) =>
        faceColor(ctx, node.faces[d].textureId, node.faces[d].uv, node.id, prims[i]?.uvs),
      ),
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
    rgbs: dirs.map((d, i) =>
      faceColor(ctx, node.faces[d].textureId, node.faces[d].uv, node.id, prims[i]?.uvs),
    ),
  };
};

const appendSurface = (ctx: Lod2Ctx, { rgb, emits, paint }: SurfaceSample) => {
  ctx.colors.push(...rgb);
  ctx.paint.push(paint);
  if (emits) ctx.emission.push(ctx.colors.length / 3 - 1);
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
      appendSurface(ctx, rgb);
    }
    for (let i = 0; i < prim.indices.length; i += 1) ctx.indices.push(base + prim.indices[i]!);
  }
};

// Each wall takes a real chart colour. Count projected area inside this
// piece, so a bright inset does not tint the entire surrounding material.
const regionColor = (ctx: Lod2Ctx, parts: Detail[], wall?: Wall): SurfaceSample => {
  const votes = new Map<string, { sample: SurfaceSample; weight: number }>();
  for (const part of parts) {
    const { node } = part;
    const world = ctx.worlds.get(node.id)!;
    const data = ctx.surfaces.get(node.id) ?? lod2PartPrims(ctx, node);
    ctx.surfaces.set(node.id, data);
    const scale = wall ? wallOverlap(wall, part) : 1;
    if (!scale) continue;
    for (const [index, prim] of data.prims.entries()) {
      const weight = scale * surfaceArea(prim, world, wall?.face);
      if (!weight) continue;
      const sample = data.rgbs[index]!;
      if (wall && sample.chart?.painted) return sample;
      const key = `${sample.rgb.join()}/${sample.emits}/${sample.paint?.channel}/${sample.paint?.tone}`;
      const vote = votes.get(key) ?? { sample, weight: 0 };
      vote.weight += weight;
      votes.set(key, vote);
    }
  }
  const best = [...votes.values()].sort((a, b) => b.weight - a.weight)[0];
  if (!best && wall) return regionColor(ctx, parts);
  return best?.sample ?? faceColor(ctx, null);
};

const wallOverlap = (wall: Wall, part: ModelAabb) => {
  let scale = 1;
  for (const axis of axes) {
    if (axis === wallAxis(wall.face)) continue;
    const size = part.max[axis] - part.min[axis];
    const span =
      Math.min(part.max[axis], wall.max[axis]) - Math.max(part.min[axis], wall.min[axis]);
    if (size > 0) scale *= Math.max(0, span) / size;
  }
  return scale;
};
const surfaceArea = (prim: GltfPrimitiveData, world: Mat4, face?: CubeFaceDirection) => {
  const vertex = (i: number) => {
    const j = 3 * prim.indices[i]!;
    return transformPointMat4(world, [
      prim.positions[j]!,
      prim.positions[j + 1]!,
      prim.positions[j + 2]!,
    ]);
  };
  let weight = 0;
  for (let i = 0; i < prim.indices.length; i += 3) {
    const a = vertex(i);
    const normal = cross3(sub3(vertex(i + 1), a), sub3(vertex(i + 2), a));
    weight += face ? Math.max(0, dot3(normal, CUBE_FACE_FRAMES[face].normal)) : length3(normal);
  }
  return weight;
};

const appendWall = (ctx: Lod2Ctx, box: Wall, color: SurfaceSample) => {
  const { face } = box;
  const start = ctx.positions.length / 3;
  if (color.chart) ctx.charts.push({ ...color.chart, start });
  for (const v of cubeFaceCorners(face, box.min, box.max)) {
    ctx.positions.push(...v);
    ctx.normals.push(...CUBE_FACE_FRAMES[face].normal);
    appendSurface(ctx, color);
  }
  ctx.indices.push(start, start + 1, start + 2, start, start + 2, start + 3);
};

// Sweep the longest axis so a row of separated details only visits nearby
// boxes. Traverse neighbours in source order, independent of the sweep axis.
function* neighbours<T extends ModelAabb>(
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

const connectedGroups = <T extends ModelAabb>(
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

interface MergeScore {
  cost: number;
  support: boolean;
}

// Spend contacts away from the feet first, then minimise the added silhouette.
// Traversal follows the canonical scene order, including equal-cost ties.
const mergeContact = <T extends Detail>(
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
        const required = face === end && !neighbours.length;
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

// The best remaining choice is scored again against the plan it would join.
const spendOutline = <T, P extends { cost: number }>(
  plan: P,
  choices: { item: T; priority?: number; score: (plan: P) => number }[],
  budget: number,
  include: (plan: P, item: T) => P,
) => {
  const rank = (a: { priority: number; value: number }, b: { priority: number; value: number }) =>
    b.priority - a.priority || b.value - a.value;
  const queue = choices
    .map((c) => ({ ...c, priority: c.priority ?? 0, value: c.score(plan) }))
    .sort(rank);
  while (queue.length && plan.cost + 2 <= budget) {
    const best = queue.shift()!;
    best.value = best.score(plan);
    if (queue[0] && rank(best, queue[0]) > 0) {
      const at = queue.findIndex((c) => rank(best, c) < 0);
      queue.splice(at < 0 ? queue.length : at, 0, best);
      continue;
    }
    const next = include(plan, best.item);
    if (next.cost <= budget) plan = next;
  }
  return plan;
};

type Wall = ModelAabb & { face: CubeFaceDirection; binding?: WallEdge };
const wallAxis = (face: CubeFaceDirection) => axes.find((i) => CUBE_FACE_FRAMES[face].normal[i])!;
const wallPlane = (wall: Wall, axis: number) =>
  CUBE_FACE_FRAMES[wall.face].normal[axis]! > 0 ? wall.max[axis]! : wall.min[axis]!;

// A two-sided wall owns each point on its plane once, even when the
// neighbouring outline is driven by a different joint.
const exteriorWalls = (walls: Wall[][], boxes: ModelAabb[]) => {
  const result = walls.map((): Wall[] => []);
  const planes = new Map<string, Wall[]>();
  const ordered = walls.flatMap((list, i) => list.map((w) => ({ i, w })));
  for (const { i, w } of ordered.sort((a, b) => area(b.w) - area(a.w))) {
    const axis = wallAxis(w.face);
    const key = (value: number) => axis + ':' + value.toFixed(7);
    const depth = wallPlane(w, axis);
    let plane = planes.get(key(depth)) ?? [];
    let face = w;
    // If two inset walls coincide, the exposed surface of the smaller
    // attachment can still sit at its own authored depth.
    if (w.min[axis] === w.max[axis] && plane.some((other) => wallOverlap(w, other) > 0)) {
      const outer = wallPlane({ ...w, ...boxes[i]! }, axis);
      const min: [number, number, number] = [...w.min],
        max: [number, number, number] = [...w.max];
      min[axis] = max[axis] = outer;
      face = { ...w, min, max };
      plane = planes.get(key(outer)) ?? [];
    }
    let pieces = [face];
    for (const other of plane)
      pieces = pieces.flatMap((piece) =>
        subtractFace(piece, other, axis).map((p) => ({ ...piece, ...p })),
      );
    result[i]!.push(...pieces);
    plane.push(...pieces);
    planes.set(key(wallPlane(face, axis)), plane);
  }
  return result;
};

// Maximal empty rectangles on the source grid. Each rectangle can be
// subtracted from both walls of a projection without shifting a voxel edge.
const voids = (parts: Region[], view: Silhouette) => {
  const [u, v] = view.sides;
  const edges = (i: number) =>
    [...new Set(parts.flatMap((p) => [p.min[i]!, p.max[i]!]))].sort((a, b) => a - b);
  const x = edges(u),
    y = edges(v);
  const starts = x.map(() => y[0]!);
  const gaps = [];
  const box = envelope(parts);
  for (let row = 1; row < y.length; row++) {
    const top = y[row]!;
    const active = parts.filter((p) => p.min[v] < top && p.max[v] > y[row - 1]!);
    const stack: { left: number; bottom: number }[] = [];
    for (const [i, right] of x.entries()) {
      if (active.some((p) => p.min[u] <= right && p.max[u] > right)) starts[i] = top;
      const bottom = i === x.length - 1 ? top : starts[i]!;
      let left = right;
      while (stack.length && stack.at(-1)!.bottom < bottom) {
        const run = stack.pop()!;
        left = run.left;
        const min: [number, number, number] = [...box.min],
          max: [number, number, number] = [...box.max];
        min[u] = left;
        max[u] = right;
        min[v] = run.bottom;
        max[v] = top;
        gaps.push({ min, max });
      }
      if (bottom < top && stack.at(-1)?.bottom !== bottom) stack.push({ left, bottom });
    }
  }
  return gaps;
};

const projectedCuts = (group: FigureGroup, walls: Wall[], views: Silhouette[]) => {
  const { parts } = group;
  if (parts.length < 2 || walls.some((w) => w.binding)) return [];
  const bounds = envelope(parts);
  return [...new Set(walls.map((w) => wallAxis(w.face)))].flatMap((axis) => {
    const view = views[axis]!;
    return voids(parts, view).flatMap((gap) => {
      const rect = cellRect(view, gap);
      const pixels = view.empty(rect);
      const opening = view.openings(rect);
      if (!pixels || (!opening && Math.min(rect.x1 - rect.x0, rect.y1 - rect.y0) < 2)) return [];
      const edges = view.sides.filter(
        (i) => gap.min[i] === bounds.min[i] || gap.max[i] === bounds.max[i],
      ).length;
      return [{ axis, gap, pixels: pixels + opening, priority: Number(opening > 0 && edges < 2) }];
    });
  });
};

// Fit each remaining rectangle to the part of the source it covers.
// A central opening also exposes the steps outside its two jambs.
const cutWalls = (parts: Region[], walls: Wall[], axis: number, gap: ModelAabb) =>
  walls.flatMap((wall) => {
    if (wallAxis(wall.face) !== axis) return [wall];
    return subtractFace(wall, gap, axis).flatMap((piece) => {
      const contributors = parts.filter((p) => wallOverlap({ ...piece, face: wall.face }, p) > 0);
      if (!contributors.length) return [];
      const bounds = envelope(contributors);
      const min: [number, number, number] = [...piece.min],
        max: [number, number, number] = [...piece.max];
      for (const i of axes)
        if (i !== axis) {
          min[i] = Math.max(min[i], bounds.min[i]);
          max[i] = Math.min(max[i], bounds.max[i]);
        }
      return [{ ...wall, min, max }];
    });
  });

// A clipped wall can cost more than the original. Spend the remaining
// rectangles on the largest pieces, never dropping a group's only wall.
const trimSplitWalls = (exterior: Wall[][], budget: number) => {
  let cost = wallCost(exterior);
  if (cost <= budget) return;
  const pieces = exterior.flatMap((list) => list.map((w) => ({ list, w, size: wallFootprint(w) })));
  for (const { list, w } of pieces.sort((a, b) => a.size - b.size)) {
    if (cost <= budget) break;
    if (!list.some((other) => other !== w && other.face === w.face)) continue;
    list.splice(list.indexOf(w), 1);
    cost -= 2;
  }
};

const wallFootprint = (wall: Wall) => {
  const [, u, v] = CUBE_FACE_FRAMES[wall.face].axes;
  return (wall.max[u] - wall.min[u]) * (wall.max[v] - wall.min[v]);
};
const wallCost = (walls: Wall[][]) => walls.reduce((n, w) => n + 2 * w.length, 0);
// A two-sided step needs its reverse only where the transverse walls
// cannot supply the sampled depth. Use the same endpoint reservation as
// the original shell and charge the actual clipped rectangles.
const contourWalls = (
  group: FigureGroup,
  original: Wall[],
  axis: number,
  gap: ModelAabb,
  worlds: ModelBoundsAnalysis['worlds'],
  projection?: Projection,
) => {
  const cut = cutWalls(group.parts, original, axis, gap);
  const face = original.find((w) => wallAxis(w.face) === axis)?.face;
  if (!projection || !face) return cut;
  const back = CUBE_FACE_FRAMES[face].opposite;
  const { binding } = group.parts[0]!;
  const ends = (w: Wall) => wallEndpoints(w, binding, worlds, projection.project);
  const covered = new Uint8Array(projection.capacity);
  for (const w of original) for (const end of ends(w)) covered[end] = 1;
  const providers = new Map(cut.map((w) => [w, ends(w)]));
  const fixed = new Set(cut.filter((w) => w.face !== back));
  const { keep } = reserveEndpoints(fixed, { providers, covered });
  for (const w of keep) for (const end of providers.get(w)!) covered[end] = 0;
  return covered.includes(1) ? original : cut.filter((w) => keep.has(w));
};

const wallContours = (
  groups: FigureGroup[],
  walls: Wall[][],
  budget: number,
  worlds: ModelBoundsAnalysis['worlds'],
  projection?: Projection,
) => {
  if (wallCost(walls) >= budget) return { walls, cost: wallCost(walls) };
  const parts = groups.flatMap((g) => g.parts);
  const views = axes.map((axis) => silhouette(parts, axis, envelope(parts)));
  const choices = groups.flatMap((g, i) =>
    projectedCuts(g, walls[i]!, views).map(({ axis, gap, pixels, priority }) => ({
      priority,
      item: { i, axis, gap },
      score: ({ walls: chosen }: { walls: Wall[][] }) => {
        const sides = chosen[i]!.filter((w) => wallAxis(w.face) === axis);
        return (
          (pixels * sides.reduce((sum, w) => sum + wallOverlap(w, gap), 0)) /
          Math.max(1, sides.length)
        );
      },
    })),
  );
  return spendOutline(
    { cost: wallCost(walls), walls },
    choices,
    budget,
    (plan, { i, axis, gap }) => {
      const next = plan.walls.slice();
      next[i] = contourWalls(groups[i]!, next[i]!, axis, gap, worlds, projection);
      return { cost: wallCost(next), walls: next };
    },
  );
};

const fillWalls = (
  groups: FigureGroup[],
  boxes: ReturnType<typeof fitOutline>[],
  faces: CubeFaceDirection[][],
  extras: ReturnType<typeof extraFaces>,
  walls: number,
  worlds: ModelBoundsAnalysis['worlds'],
  projection: Projection | undefined,
  budget: number,
) => {
  const limit = Math.min(budget, MODEL_LOD.maxLod2Triangles);
  if (2 * walls + 2 > limit) return;
  const score = (i: number, face: CubeFaceDirection, size: number) => {
    if (!projection) return size;
    const joint = groups[i]!.parts[0]!.binding;
    const box = boxes[i]!;
    const inverse = invertAffineMat4(worlds.get(joint)!);
    return projection.project(
      joint,
      cubeFaceCorners(face, box.min, box.max).map((v) =>
        scale3(transformPointMat4(inverse, v), 16),
      ),
      2,
    ).score;
  };
  const choice = (i: number, face: CubeFaceDirection, priority: number, size: number) => {
    const value = score(i, face, size);
    return { item: { i, face }, priority, score: () => value };
  };
  const choices = extras
    .filter((x) => !x.required)
    .map(({ i, face, priority, size }) => choice(i, face, priority, size));
  for (const [i, g] of groups.entries()) {
    if (g.tip || boxes[i]!.plane) continue;
    for (const face of vertical)
      if (!faces[i]!.includes(face)) choices.push(choice(i, face, -1, 0));
  }
  spendOutline({ cost: 2 * walls }, choices, limit, (p, { i, face }) => {
    faces[i]!.push(face);
    return { cost: p.cost + 2 };
  });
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
  const outlines = () => groups.map((g, i) => outlinePlan(doc, g, boxes[i]!, faces[i]!, gap));
  if (groups.length * 2 > budget) return { groups, walls: outlines() };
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
  const base = outlines();
  if (walls * 2 > budget) return { groups, walls: base };
  const exterior = exteriorWalls(base, boxes);
  trimSplitWalls(exterior, budget);
  const limit =
    walls * 2 <= MODEL_LOD.maxLod2Triangles ? Math.min(budget, MODEL_LOD.maxLod2Triangles) : budget;
  const contour = wallContours(groups, exterior, limit, worlds, projection);
  fillWalls(groups, boxes, faces, extras, contour.cost / 2, worlds, projection, budget);
  const finished = outlines().map((list, i) => [
    ...contour.walls[i]!,
    ...list.filter((w) => !base[i]!.some((b) => b.face === w.face)),
  ]);
  const result = exteriorWalls(finished, boxes);
  return { groups, walls: wallCost(result) <= budget ? result : contour.walls };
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
  for (const reach of [0, ...reaches]) {
    const groups = figureGroups(parts, 2, reach);
    // Without sampled validation, a reach can only fit a real subpixel bridge.
    if (reach && !posed && groups.every((g) => connectedGroups(g.parts).length === 1)) continue;
    groups.sort((a, b) => Number(a.tip) - Number(b.tip));
    // Even identical islands can change their wall count, plane thickness
    // or joint bindings. Let the decoded pose check decide each fit.
    const plan = figureFaces(doc, groups, budget, reach, worlds, posed ? figure : undefined);
    const triangles = plan.walls.reduce((n, f) => n + 2 * f.length, 0);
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
      ? {
          axis: depth,
          edge: front,
          id: side ? neck.joint.id : parts[0]!.joint.id,
        }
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
  const { keep } = reserveEndpoints(new Set<Choice>(), {
    providers,
    covered: missing,
  });
  for (const { i, face } of keep) faces[i]!.push(face);
  return keep.size;
};

const wallEndpoints = (
  wall: Wall,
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
    ).ends;
  });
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

interface Solid extends ModelAabb {
  parts: Detail[];
  driver: string;
  /** Faces only cover each other within one emission frame. */
  frame: string;
  solid: boolean;
  fixed: boolean;
  cost: number;
}

const solidParts = (
  a: LodAnalysis,
  textured?: {
    owners: ReadonlySet<string>;
    frame: (node: LodPartNode) => string;
  },
  groups?: Detail[][],
) => {
  const boxes: Solid[] = [];
  for (const parts of groups ?? a.details.map((p) => [p])) {
    const p = parts[0]!;
    const { node } = p;
    const size = a.parts.get(node.id)!;
    if (!groups && !size.triCount) continue;
    const [x, y, z] = sub3(p.max, p.min);
    const solid =
      node.kind === 'cube' &&
      node.geometryMode === 'axis-box' &&
      size.exposedTriangles === 12 &&
      Math.abs(x * y * z * 16 ** 3 - size.volume) < 1e-6;
    boxes.push({
      ...envelope(parts),
      parts,
      driver: p.driver,
      solid: parts.length > 1 || solid,
      frame: textured?.frame(node) ?? p.driver,
      fixed: !!textured?.owners.has(node.id),
      cost: parts.length > 1 ? 12 : (size.exposedTriangles ?? size.triCount),
    });
  }
  return boxes;
};

const compareSolids = (a: Solid, b: Solid) =>
  area(b) - area(a) || compareText(a.parts[0]!.node.id, b.parts[0]!.node.id);

const rigidContact = (a: Solid, b: Solid) =>
  a.driver === b.driver && touches(a, b) && a.parts.some((p) => b.parts.some((q) => touches(p, q)));

// The middle switch samples half pixels to keep narrow steps between spans.
// Far outline scoring counts whole projected pixels.
interface Silhouette {
  scale: number;
  sides: readonly [0 | 1 | 2, 0 | 1 | 2];
  min: Vec3;
  width: number;
  outline: Uint8Array;
  empty: ReturnType<typeof summed>;
  openings: ReturnType<typeof summed>;
}
type Silhouettes = ReadonlyMap<string, readonly Silhouette[]>;

const cellRect = (
  { sides: [u, v], min, scale }: Pick<Silhouette, 'sides' | 'min' | 'scale'>,
  box: ModelAabb,
) => {
  const cell = (i: 0 | 1 | 2) => {
    const lo = Math.round((box.min[i] - min[i]) * scale);
    return [lo, Math.max(lo + 1, Math.round((box.max[i] - min[i]) * scale))] as const;
  };
  const [x0, x1] = cell(u),
    [y0, y1] = cell(v);
  return { x0, x1, y0, y1 };
};

const paint = (
  view: Pick<Silhouette, 'sides' | 'min' | 'width' | 'scale'>,
  cells: Uint8Array,
  box: ModelAabb,
) => {
  paintRect(view.width, cells, cellRect(view, box));
};
const paintRect = (
  width: number,
  cells: Uint8Array,
  { x0, x1, y0, y1 }: ReturnType<typeof cellRect>,
) => {
  for (let y = y0; y < y1; y++) cells.fill(1, y * width + x0, y * width + x1);
};

// Mark the inside of an empty run between two solids. Small steps may close
// up to an eighth of it at each rim, so every opening keeps most of its span.
const spanGaps = (
  solid: Uint8Array,
  sides: Uint8Array,
  start: number,
  step: number,
  count: number,
) => {
  let last = count;
  for (let i = 0; i < count; i++) {
    if (!solid[start + i * step]) continue;
    const gap = i - last - 1;
    const rim = gap > 2 ? Math.ceil(gap / 8) : 0;
    if (gap > 1) for (let k = last + 1 + rim; k < i - rim; k++) sides[start + k * step]!++;
    last = i;
  }
};

// Summed cells answer every join, however many came before it.
const summed = (width: number, height: number, cell: (i: number) => boolean) => {
  const row = width + 1;
  const sum = new Uint32Array(row * (height + 1));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      sum[(y + 1) * row + x + 1] =
        Number(cell(y * width + x)) +
        sum[y * row + x + 1]! +
        sum[(y + 1) * row + x]! -
        sum[y * row + x]!;
  return ({ x0, x1, y0, y1 }: ReturnType<typeof cellRect>) =>
    sum[y1 * row + x1]! - sum[y1 * row + x0]! - sum[y0 * row + x1]! + sum[y0 * row + x0]!;
};

const silhouette = (parts: (Solid | Region)[], axis: number, bounds: ModelAabb): Silhouette => {
  const scale = pixelsPerMeter(2);
  const sides = [axes[(axis + 1) % 3]!, axes[(axis + 2) % 3]!] as const;
  const { x1, y1 } = cellRect({ sides, min: bounds.min, scale }, bounds);
  const [width, height] = [x1 + 1, y1 + 1];
  const view = { sides, min: bounds.min, width, scale, solid: new Uint8Array(width * height) };
  for (const p of parts) if (!('solid' in p) || p.solid) paint(view, view.solid, p);
  const closed = new Uint8Array(view.solid.length);
  for (let y = 0; y < height; y++) spanGaps(view.solid, closed, y * width, 1, width);
  for (let x = 0; x < width; x++) spanGaps(view.solid, closed, x, width, height);
  const empty = summed(width, height, (i) => !view.solid[i]);
  const openings = summed(width, height, (i) => closed[i] === 2);
  const outline = view.solid.slice();
  for (const p of parts) paint(view, outline, p);
  return { ...view, outline, empty, openings };
};

const silhouettes = (boxes: Solid[]): Silhouettes => {
  const frames = new Map<string, Solid[]>();
  for (const b of boxes) frames.set(b.driver, [...(frames.get(b.driver) ?? []), b]);
  return new Map(
    [...frames].map(([driver, parts]) => {
      const bounds = envelope(parts);
      const views = axes.map((axis) => silhouette(parts, axis, bounds));

      return [driver, views];
    }),
  );
};

// The loss is the most empty pixels a rectangular join fills in one projection.
// Compare with both boxes and with the source, which earlier joins cannot inflate.
const joinLoss = (a: Solid, b: Solid, views: readonly Silhouette[]) => {
  const bounds = envelope([a, b]);
  const span = sub3(bounds.max, bounds.min);
  const u = sub3(a.max, a.min),
    v = sub3(b.max, b.min);
  const overlap = axes.map((i) => u[i] + v[i] - span[i]);
  if (overlap.filter((x) => x > 1e-7).length < 2) return Infinity;
  let loss = Math.max(
    ...axes.map((i) => {
      const j = axes[(i + 1) % 3]!;
      const filled = span[i] * span[j] - u[i] * u[j] - v[i] * v[j] + overlap[i]! * overlap[j]!;
      return filled * pixelsPerMeter(2) ** 2;
    }),
  );
  if (loss < 1e-7) return 0;
  for (const view of views) {
    const rect = cellRect(view, bounds);
    if (view.openings(rect)) return Infinity;
    loss = Math.max(loss, view.empty(rect));
  }
  return loss;
};

// The first part carries the joined box and its texture. It must be
// aligned with the box, and the largest one shows the most.
const joinSolids = (a: Solid, b: Solid): Solid => {
  const first = a.solid && (!b.solid || area(a.parts[0]!) >= area(b.parts[0]!));
  const [host, other] = first ? [a, b] : [b, a];
  const parts = [...host.parts, ...other.parts];
  return { ...host, ...envelope([a, b]), parts, cost: 12 };
};

const consolidate = (boxes: Solid[], loss: number, views: Silhouettes) => {
  const live = new Set(boxes);
  for (;;) {
    const pairs: { a: Solid; b: Solid; error: number }[] = [];
    const parts = [...live].filter((b) => !b.fixed);
    for (const [i, j] of neighbours(parts, 0, rigidContact)) {
      const a = parts[i]!,
        b = parts[j]!;
      if (!a.solid && !b.solid) continue;
      const error = joinLoss(a, b, views.get(a.driver)!);
      if (error <= loss) pairs.push({ a, b, error });
    }
    if (!pairs.length) return [...live].sort(compareSolids);
    for (const { a, b } of pairs.sort((a, b) => a.error - b.error)) {
      if (!live.has(a) || !live.has(b)) continue;
      live.delete(a);
      live.delete(b);
      live.add(joinSolids(a, b));
    }
  }
};

// Split the face around the footprint of a neighbouring solid.
// Each surviving rectangle is an actual pair of indexed triangles.
const subtractFace = (face: ModelAabb, other: ModelAabb, axis: number) => {
  const sides = axes.filter((i) => i !== axis);
  if (sides.some((i) => other.min[i] >= face.max[i] || other.max[i] <= face.min[i])) return [face];
  const pieces: ModelAabb[] = [];
  const min: [number, number, number] = [...face.min],
    max: [number, number, number] = [...face.max];
  for (const i of sides) {
    if (min[i] < other.min[i]) {
      const edge: [number, number, number] = [...max];
      edge[i] = other.min[i];
      pieces.push({ min: [...min], max: edge });
      min[i] = edge[i];
    }
    if (max[i] > other.max[i]) {
      const edge: [number, number, number] = [...min];
      edge[i] = other.max[i];
      pieces.push({ min: edge, max: [...max] });
      max[i] = edge[i];
    }
  }
  return pieces;
};

const boxExterior = (box: Solid, index: number, boxes: Solid[]) => {
  if (!box.solid) return { cost: box.cost, walls: [] };
  const neighbours = boxes.filter(
    (b) => b !== box && b.solid && b.frame === box.frame && touches(b, box),
  );
  const walls = CUBE_FACE_DIRECTIONS.flatMap((face) => {
    const normal = CUBE_FACE_FRAMES[face].normal;
    const axis = axes.find((i) => normal[i])!;
    const [end, start] = normal[axis] > 0 ? (['max', 'min'] as const) : (['min', 'max'] as const);
    const edge = box[end][axis];
    let pieces: ModelAabb[] = [box];
    // Coplanar walls must not overlap. A buried one only goes if that saves a face.
    for (const b of neighbours) {
      if ((b[start][axis] - edge) * normal[axis] > 0) continue;
      const beyond = (b[end][axis] - edge) * normal[axis];
      if (beyond < 0 || (beyond === 0 && boxes.indexOf(b) > index)) continue;
      const open = pieces.flatMap((p) => subtractFace(p, b, axis));
      if (beyond === 0 || open.length <= pieces.length) pieces = open;
    }
    return pieces.map((p) => ({ ...p, face }));
  });
  return { cost: walls.length * 2, walls };
};

interface Exterior {
  boxes: Solid[];
  faces: ReturnType<typeof boxExterior>[];
  cost: number;
}

// Added boxes only change the walls of the boxes they touch.
const exterior = (added: Solid[], plan?: Exterior): Exterior => {
  const boxes = [...(plan?.boxes ?? []), ...added];
  const faces = boxes.map((box, i) => {
    const known = plan?.faces[i];
    return known && !added.some((b) => touches(b, box)) ? known : boxExterior(box, i, boxes);
  });
  return { boxes, faces, cost: faces.reduce((n, f) => n + f.cost, 0) };
};

interface Supports {
  /** The next part on the shortest way to the root of an island. */
  path: Map<Solid, Solid>;
  corners: Map<Solid, { other: Solid; posts: Solid[] }[]>;
}

// Parallel supports between two bodies carry them at their outer corners.
// Those between the corners compete for the budget like any other part.
const cornerSupports = (island: Solid[], corners: Supports['corners']) => {
  const spans = new Map<string, { axis: 0 | 1 | 2; ends: [Solid, Solid]; braces: Solid[] }>();
  for (const box of island) {
    const lengths = sub3(box.max, box.min);
    const axis = axes.find((i) => lengths[i] === Math.max(...lengths))!;
    const ends = island.filter(
      (b) =>
        b !== box &&
        touches(box, b) &&
        axes.every((i) => i === axis || (b.min[i] < box.max[i] && b.max[i] > box.min[i])),
    );
    const lo = ends.find((b) => b.max[axis] <= box.min[axis] + 1e-7);
    const hi = ends.find((b) => b.min[axis] >= box.max[axis] - 1e-7);
    if (!lo || !hi) continue;
    const key = [axis, island.indexOf(lo), island.indexOf(hi)].join();
    const span = spans.get(key) ?? { axis, ends: [lo, hi], braces: [] };
    span.braces.push(box);
    spans.set(key, span);
  }
  for (const { axis, ends, braces } of spans.values()) {
    const [u, v] = axes.filter((i) => i !== axis);
    const posts = [1, -1].flatMap((x) =>
      [1, -1].map((y) => {
        const reach = (b: Solid) => x * (b.min[u!] + b.max[u!]) + y * (b.min[v!] + b.max[v!]);
        return braces.reduce((a, b) => (reach(b) > reach(a) + 1e-7 ? b : a));
      }),
    );
    for (const [end, other] of [ends, [...ends].reverse()] as [Solid, Solid][])
      corners.set(end, [...(corners.get(end) ?? []), { other, posts }]);
  }
};

const middleVehicle = (
  document: ProjectDocument,
  a: LodAnalysis,
  owners: ReadonlySet<string>,
  budget: number,
  projection: Projection,
) => {
  const isOpaque = createFaceOpacityCheck(document);
  // The textured tier culls faces between opaque cubes of the same parent.
  const frame = (node: LodPartNode) =>
    node.kind === 'cube' && CUBE_FACE_DIRECTIONS.every((d) => isOpaque(node.faces[d]))
      ? `parent:${node.parentId}`
      : node.id;
  const plan = rigidOutline(solidParts(a, { owners, frame }), a, projection, budget);
  budget -= plan.cost;
  const groups: Detail[][] = [];
  for (const b of plan.boxes) {
    const extra =
      b.parts.reduce((n, p) => n + (a.parts.get(p.node.id)!.exposedTriangles ?? 0), 0) - b.cost;
    if (b.parts.length > 1 && extra <= budget) {
      budget -= extra;
      groups.push(...b.parts.map((p) => [p]));
    } else groups.push(b.parts);
  }
  return texturedGroups(groups, a.worlds);
};

// Connect every part through the original contact graph. A long run
// of trim against one wall does not create new load paths.
const supportsOf = (islands: Solid[][]): Supports => {
  const supports: Supports = { path: new Map(), corners: new Map() };
  const { path, corners } = supports;
  for (const island of islands) {
    const root = island[0]!;
    const queue = [root];
    for (const p of queue)
      for (const b of island) {
        if (b === root || path.has(b) || !rigidContact(p, b)) continue;
        path.set(b, p);
        queue.push(b);
      }
    cornerSupports(island, corners);
  }
  return supports;
};

// A part brings its way to the chosen ones, and the corner
// supports of every pair of bodies that it completes.
const missingParts = (b: Solid, chosen: ReadonlySet<Solid>, { path, corners }: Supports) => {
  const parts = new Set<Solid>();
  for (let p: Solid | undefined = b; p && !chosen.has(p); p = path.get(p)) parts.add(p);
  for (const p of [...parts])
    for (const { other, posts } of corners.get(p) ?? [])
      if (chosen.has(other) || parts.has(other))
        for (const post of posts) if (!chosen.has(post)) parts.add(post);
  return [...parts];
};

const projectedSolid = (b: Solid, a: LodAnalysis, projection: Projection) => {
  const joint = b.driver || b.parts[0]!.binding!;
  const inverse = joint && invertAffineMat4(a.worlds.get(joint)!);
  const corners = [
    ...cubeFaceCorners('up', b.min, b.max),
    ...cubeFaceCorners('down', b.min, b.max),
  ];
  return projection.project(
    joint,
    corners.map((v) => scale3(inverse ? transformPointMat4(inverse, v) : v, 16)),
    2,
  );
};

const reserveSolids = (
  boxes: Solid[],
  scores: Map<Solid, ReturnType<Projection['project']>>,
  a: LodAnalysis,
  projection: Projection,
) => {
  for (const b of boxes) if (!scores.has(b)) scores.set(b, projectedSolid(b, a, projection));
  boxes.sort((p, q) => scores.get(q)!.score - scores.get(p)!.score || compareSolids(p, q));
  const providers = new Map(boxes.map((b) => [b, scores.get(b)!.ends]));
  const islands = connectedGroups(boxes, 0, rigidContact);
  const required = new Set(islands.map((g) => g[0]!));
  for (const b of boxes) if (b.fixed) required.add(b);
  const { keep: ends } = reserveEndpoints(required, {
    providers,
    covered: new Uint8Array(projection.capacity).fill(1),
  });
  const supports = supportsOf(islands);
  const keep = new Set<Solid>();
  for (const b of ends) for (const p of missingParts(b, keep, supports)) keep.add(p);
  return { keep, scores, supports };
};

// Spend on the pixels a part and its missing supports still add to the
// outline of their frame. Covered relief only competes for what is left.
const spendSolids = (
  boxes: Solid[],
  { keep, scores, supports }: ReturnType<typeof reserveSolids>,
  views: Silhouettes,
  budget: number,
) => {
  const chosen = new Set(keep);
  const covered = new Map(
    [...views].map(([id, v]) => [id, v.map((s) => new Uint8Array(s.outline.length))]),
  );
  const cover = (b: Solid) => {
    views.get(b.driver)!.forEach((v, i) => paint(v, covered.get(b.driver)![i]!, b));
  };
  keep.forEach(cover);
  const missing = (b: Solid) => missingParts(b, chosen, supports);
  const uncovered = (b: Solid) => {
    let open = 0,
      total = 0;
    for (const [i, view] of views.get(b.driver)!.entries()) {
      const cells = covered.get(b.driver)![i]!;
      const { x0, x1, y0, y1 } = cellRect(view, b);
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) open += 1 - cells[y * view.width + x]!;
      total += (x1 - x0) * (y1 - y0);
    }
    return open / total;
  };
  const score = (b: Solid) => {
    const parts = missing(b);
    const gain = parts.reduce((n, p) => n + scores.get(p)!.score * (uncovered(p) + 0.01), 0);
    return parts.length ? gain / parts.reduce((n, p) => n + p.cost, 0) : 0;
  };
  return spendOutline(
    exterior([...keep]),
    boxes.filter((b) => !keep.has(b)).map((item) => ({ item, score: () => score(item) })),
    budget,
    (p, b) => {
      const parts = missing(b);
      const next = parts.length ? exterior(parts, p) : p;
      if (next.cost <= budget)
        for (const q of parts) {
          chosen.add(q);
          cover(q);
        }
      return next;
    },
  );
};

const outlineError = (views: Silhouettes, boxes: Solid[]) => {
  let error = 0;
  for (const [driver, frame] of views)
    for (const view of frame) {
      const cells = new Uint8Array(view.outline.length);
      for (const b of boxes) if (b.driver === driver) paint(view, cells, b);
      for (const [i, cell] of cells.entries()) error += cell ^ view.outline[i]!;
    }
  return error;
};

// Join only as far as it helps: the admissible outline closest to the source wins.
const rigidOutline = (boxes: Solid[], a: LodAnalysis, projection: Projection, budget: number) => {
  const views = silhouettes(boxes);
  const scores = new Map<Solid, ReturnType<Projection['project']>>();
  let best: { plan: Exterior; error: number } | undefined;
  // No join can fill more pixels than its frame has.
  const pixels = Math.max(0, ...[...views.values()].flat().map((v) => v.outline.length));
  for (let loss = 0; loss <= pixels; loss = loss * 2 || 1) {
    boxes = consolidate(boxes, loss, views);
    const reserved = reserveSolids(boxes, scores, a, projection);
    let plan = exterior([...reserved.keep]);
    // A distant tier never costs more than the near one it replaces.
    if (plan.cost <= budget)
      plan = spendSolids(boxes, reserved, views, Math.min(budget, a.lod0TriCount));
    // Without an admissible plan the cheapest one explains the rejection.
    const error = plan.cost > budget ? Infinity : outlineError(views, plan.boxes);
    if (!best || error < best.error || (error === best.error && plan.cost < best.plan.cost))
      best = { plan, error };
    // Coarser joins cannot improve a complete outline or one already past its best.
    else if (best.error < Infinity) break;
    if (!error || (plan.boxes.length === boxes.length && plan.cost <= budget)) break;
  }
  return best!.plan;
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
  const missing = owners
    ? interiorProviders(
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
  for (const group of connectedGroups(
    a.details,
    0,
    (p, q) => p.driver === q.driver && touches(p, q),
  )) {
    if (group.some((p) => chosen.has(p.node.id))) continue;
    const ids = new Set(group.map((p) => p.node.id));
    const part = omitted.find((p) => ids.has(p.id));
    if (part) chosen.add(part.id);
  }
  return chosen;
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
  return mergeContact(
    groups,
    (a, b) => a[0]!.driver === b[0]!.driver && a.some((p) => b.some((q) => touches(p, q))),
    (a, b, left, right) => ({
      cost: area(envelope([a, b])) - area(a) - area(b),
      support: left.some(supports) || right.some(supports),
    }),
  );
};

interface FarGroup {
  parts: Detail[];
  binding?: string;
  walls?: Wall[];
}

const appendFar = (ctx: Lod2Ctx, groups: FarGroup[], budget: number) => {
  const skin: NonNullable<ModelLod2Mesh['skin']> = { jointIds: [], joints: [] };
  for (const { parts, binding, walls } of groups) {
    const { node } = parts[0]!;
    if (walls) {
      for (const wall of walls) {
        appendWall(ctx, wall, regionColor(ctx, parts, wall));
        if (binding) bindFarVertices(ctx, skin, binding, wall.binding);
      }
    } else {
      appendLod2Prims(ctx, node, ctx.worlds.get(node.id)!);
      if (binding) bindFarVertices(ctx, skin, binding);
    }
    if (ctx.indices.length / 3 > budget) ctx.missing ??= node.id;
  }
  return skin.joints.length ? skin : undefined;
};

const farGroups = (
  groups: Detail[][],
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

// Exact geometry first, then same-frame contact merges. When the drivers
// alone need more faces than fit, spend walls on their separate outlines.
function* detailPlans(
  doc: ProjectDocument,
  a: LodAnalysis,
  groups: Detail[][],
  kept: Set<string>,
  budget: number,
) {
  yield undefined;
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
  projection: Projection | undefined,
): Generator<ModelLod2Mesh | { required: number; budget: number; missing?: string }> {
  const target = Math.min(Math.floor(a.lod0TriCount * lod.targetLod1Ratio), lod.maxLod2Triangles);
  const figure = a.regions && { parts: a.regions.parts, ...projection! };
  const budget = figure && !('enforceLods' in lod) ? target : lod.maxLod2Triangles;
  const vehicle = isVehicle(lod) ? rigidOutline(solidParts(a), a, projection!, budget) : undefined;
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
