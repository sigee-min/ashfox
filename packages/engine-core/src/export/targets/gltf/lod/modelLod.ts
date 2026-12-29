import type { MODEL_LOD } from '../../../../model/compiled';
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
  type CylinderNode,
  type PlaneNode,
  type ProjectDocument,
  type SceneNode,
  type TaperNode,
  type WedgeNode,
} from '../../../../model';
import { partBounds, type ModelAabb } from '../../../../model/collider';
import type { CanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { compileOpaqueCubeFaceOcclusion } from '../../../occlusion/cube';
import type { GltfPrimitiveData } from '../contract';
import type { GltfGeometryOptions } from '../mesh/binary';
import type { LinearRgb } from '../../../../textures/colorSpace';
import { resolveLod2FaceColor } from './lodMat';
import {
  collectLodTextures,
  filterLodAnims,
  lodGeometryOptions,
  retainedDetails,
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

const collectProtectedBones = (document: ProjectDocument): Set<string> => {
  const protectedBones = new Set<string>();
  for (const target of collectAnimatedNodeIds(document)) {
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
const touches = (a: ModelAabb, b: ModelAabb) =>
  axes.every((i) => a.min[i] <= b.max[i] + 1e-7 && a.max[i] >= b.min[i] - 1e-7);
const envelope = (parts: readonly ModelAabb[]) => partBounds(parts.flatMap((p) => [p.min, p.max]));
const area = (box: ModelAabb) => {
  const [x, y, z] = sub3(box.max, box.min);
  return x * y + y * z + z * x;
};

interface Detail extends ModelAabb {
  node: LodPartNode;
}

interface Region extends Detail {
  joint: BoneNode;
  limb?: string;
  tris: number;
}

// Follow attachment frames (for example a hat mount) to their anatomical joint.
const regionJoint = (doc: ProjectDocument, node: SceneNode) => {
  let joint = node.parentId && doc.scene.nodes[node.parentId];
  while (joint && joint.kind === 'bone' && !joint.role && joint.parentId)
    joint = doc.scene.nodes[joint.parentId];
  return joint && joint.kind === 'bone' ? joint : undefined;
};

const actorRegions = (doc: ProjectDocument, analysis: ModelBoundsAnalysis) => {
  if (
    !Object.values(doc.scene.nodes).some(
      (n) => n.kind === 'bone' && (n.locomotion === 'biped' || n.locomotion === 'quadruped'),
    )
  )
    return;
  const parts: Region[] = [];
  for (const p of analysis.parts.values()) {
    const node = doc.scene.nodes[p.id]!;
    const joint = regionJoint(doc, node);
    if (!isLodPart(node) || !joint || p.restHidden || !p.triCount || !p.volume) continue;
    let root = joint;
    while (root.limb && root.parentId) {
      const parent = doc.scene.nodes[root.parentId];
      if (parent?.kind !== 'bone' || parent.limb !== root.limb) break;
      root = parent;
    }
    const tris =
      node.kind === 'cube'
        ? CUBE_FACE_DIRECTIONS.filter((d) => node.faces[d].enabled).length * 2
        : p.triCount;
    parts.push({
      ...(p.surface ?? p.box),
      node,
      joint,
      limb: root.limb ? root.id : undefined,
      tris,
    });
  }
  return parts;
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

// When only bridges remain, collapse touching segments of the same leg.
// Prefer a common skin joint and never discard the part carrying the sole.
const compactLeg = (parts: Region[], worlds: ReadonlyMap<string, Mat4>, pinned: Set<string>) => {
  const candidates = parts.filter(
    (p) =>
      p.joint.limb === 'leg' &&
      (p.node.kind === 'taper' || (p.node.kind === 'cube' && p.node.geometryMode === 'axis-box')),
  );
  let pair: [Region, Region] | undefined;
  let best = Infinity;
  for (const a of candidates)
    for (const b of candidates) {
      if (pinned.has(b.node.id) || a === b || a.limb !== b.limb || !touches(a, b)) continue;
      const score = (a.joint === b.joint ? 0 : 1) + area(envelope([a, b]));
      if (score < best) {
        best = score;
        pair = [a, b];
      }
    }
  if (!pair) return false;
  const [a, b] = pair;
  const n = a.node;
  if (n.kind !== 'taper' && (n.kind !== 'cube' || n.geometryMode !== 'axis-box')) return false;
  const box = envelope(pair);
  const inverse = invertAffineMat4(worlds.get(n.id)!);
  const local = (v: Vec3) => add3(n.transform.pivot, scale3(transformPointMat4(inverse, v), 16));
  const { min: from, max: to } = partBounds([local(box.min), local(box.max)]);
  parts.splice(parts.indexOf(b), 1);
  parts[parts.indexOf(a)] = {
    ...a,
    ...box,
    node: { ...n, bounds: { from, to }, inflate: 0 },
  };
  return true;
};

const reduceActor = (
  parts: Region[],
  pinned: Set<string>,
  budget: number,
  worlds: ReadonlyMap<string, Mat4>,
) => {
  const legs = new Map<string, Region>();
  for (const p of parts) {
    if (p.joint.limb === 'leg' && p.min[1] < (legs.get(p.limb!)?.min[1] ?? Infinity))
      legs.set(p.limb!, p);
  }
  for (const leg of legs.values()) pinned.add(leg.node.id);
  const top = [...parts].sort((a, b) => b.max[1] - a.max[1] || area(b) - area(a))[0];
  if (top) pinned.add(top.node.id);
  const importance = (p: Region) => area(p) * (p.joint.limb ? 2 : 1);
  parts.sort((a, b) => importance(a) - importance(b));
  while (parts.reduce((sum, p) => sum + p.tris, 0) > budget) {
    const i = parts.findIndex((p) => !pinned.has(p.node.id) && !separates(parts, p));
    if (i >= 0) parts.splice(i, 1);
    else if (!compactLeg(parts, worlds, pinned)) break;
  }
  return new Map(parts.map((p) => [p.node.id, p.node]));
};

const isVehicle = (lod: typeof MODEL_LOD) => 'kind' in lod && lod.kind === 'vehicle';

/** Reserve the surfaces addressed by paint tracks before spending the remaining triangle budget. */
const texturedParts = (
  document: ProjectDocument,
  analysis: ModelBoundsAnalysis,
  protectedBones: Set<string>,
  lod: typeof MODEL_LOD,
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
  const regions = actorRegions(document, analysis);
  let budget = analysis.lod0TriCount * lod.targetLod1Ratio;
  if (regions) {
    const selected = reduceActor(regions, owners, budget, analysis.worlds);
    for (const p of regions) if (p.limb) protectedBones.add(p.joint.id);
    return selected;
  }
  const parts = new Map(analysis.parts);
  for (const id of owners) {
    budget -= parts.get(id)?.triCount ?? 0;
    parts.delete(id);
  }
  const { kept } = retainedDetails({ ...analysis, parts }, budget, false, isVehicle(lod));
  return new Map([...owners, ...kept].map((id) => [id, document.scene.nodes[id]!]));
};

/** Produces a simplified LOD1 ProjectDocument by pruning small parts and flattening leaf bones. */
export const buildModelLod1Document = (
  document: ProjectDocument,
  lod: typeof MODEL_LOD,
  analysis: ModelBoundsAnalysis,
): ProjectDocument => {
  const vis = analysis.visibleNodeIds;
  const protectedBones = collectProtectedBones(document);
  const selected = texturedParts(document, analysis, protectedBones, lod);
  const kept = new Set(selected.keys());
  const flat = pickFlatBones(document.scene.nodes, vis, kept, analysis, protectedBones);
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

const boxFaces = (ctx: Lod2Ctx, box: ModelAabb, color: Vec3, omit: CubeFaceDirection[] = []) => {
  for (const face of CUBE_FACE_DIRECTIONS) {
    if (omit.includes(face)) continue;
    const start = ctx.positions.length / 3;
    for (const v of cubeFaceCorners(face, box.min, box.max)) {
      ctx.positions.push(...v);
      ctx.normals.push(...CUBE_FACE_FRAMES[face].normal);
      ctx.colors.push(...color);
    }
    ctx.indices.push(start, start + 1, start + 2, start, start + 2, start + 3);
  }
};

const span = (box: ModelAabb, axis: 0 | 1 | 2, lo: number, hi: number): ModelAabb => {
  const min: [number, number, number] = [...box.min],
    max: [number, number, number] = [...box.max];
  min[axis] = lo;
  max[axis] = hi;
  return { min, max };
};

const appendQuadruped = (ctx: Lod2Ctx, legs: Region[][], body: Region[], head: Region[]) => {
  const chest = envelope(body),
    skull = envelope(head);
  const [depth, sign] = projectCardinalBasis(ctx.doc.settings.forward).forward;
  const lateral = depth === 0 ? 2 : 0;
  const feet = legs.map(envelope);
  const all = envelope([chest, ...feet]);
  const brow =
    head.filter((p) => p.joint.role === 'head').sort((a, b) => area(b) - area(a))[0] ?? skull;
  const front =
    sign === 1
      ? Math.max(brow.max[depth], all.max[depth])
      : Math.min(brow.min[depth], all.min[depth]);
  const back = sign === 1 ? all.min[depth] : all.max[depth];
  const step = sign === 1 ? brow.min[depth] : brow.max[depth];
  const base = span(chest, lateral, all.min[lateral], all.max[lateral]);
  const trunk = span(base, depth, Math.min(front, back), Math.max(front, back));
  const upper = span(
    span(trunk, 1, chest.max[1], skull.max[1]),
    depth,
    Math.min(front, step),
    Math.max(front, step),
  );
  const color = regionColor(ctx, body);
  const facing = ctx.doc.settings.forward;
  // Four legs terminate inside the belly. The shared front of the two
  // steps is a single quad: 4 x 10 + 20 triangles for the closed union.
  for (const [i, foot] of feet.entries()) {
    const leg = span(foot, 1, foot.min[1], chest.min[1]);
    boxFaces(ctx, leg, regionColor(ctx, legs[i]!), ['up']);
  }
  boxFaces(ctx, trunk, color, ['up', facing]);
  boxFaces(ctx, upper, regionColor(ctx, head), ['down', facing]);
  const roof = span(trunk, depth, Math.min(back, step), Math.max(back, step));
  for (const [face, box] of [
    ['up', roof],
    [facing, envelope([trunk, upper])],
  ] as const) {
    boxFaces(
      ctx,
      box,
      color,
      CUBE_FACE_DIRECTIONS.filter((d) => d !== face),
    );
  }
};

const connectedGroups = <T extends ModelAabb>(parts: T[]) => {
  const groups: T[][] = [];
  const remaining = new Set(parts);
  for (const start of remaining) {
    remaining.delete(start);
    const group = [start];
    for (const p of group)
      for (const q of remaining)
        if (touches(p, q)) {
          group.push(q);
          remaining.delete(q);
        }
    groups.push(group);
  }
  return groups;
};

// Spend contacts away from the feet first, then minimise the added silhouette.
// Traversal follows the canonical scene order, including equal-cost ties.
const mergeContact = <T extends Detail>(groups: T[][], supports: (part: T) => boolean) => {
  let best: { into: T[]; index: number; cost: number; support: boolean } | undefined;
  const bounds = groups.map(envelope);
  for (const [i, into] of groups.entries()) {
    for (let j = i + 1; j < groups.length; j++) {
      const other = groups[j]!;
      if (!into.some((p) => other.some((q) => touches(p, q)))) continue;
      const a = bounds[i]!,
        b = bounds[j]!;
      const cost = area(envelope([a, b])) - area(a) - area(b);
      const support = [...into, ...other].some(supports);
      if (!best || (best.support === support ? cost < best.cost : best.support))
        best = { into, index: j, cost, support };
    }
  }
  if (!best) return false;
  best.into.push(...groups.splice(best.index, 1)[0]!);
  return true;
};

const appendActor = (ctx: Lod2Ctx, parts: Region[], budget: number, lod: typeof MODEL_LOD) => {
  const legs = new Map<string, Region[]>();
  const body: Region[] = [],
    head: Region[] = [],
    arms: Region[] = [];
  for (const p of parts) {
    const { role, limb } = p.joint;
    if (limb === 'leg') {
      const list = legs.get(p.limb!) ?? [];
      list.push(p);
      legs.set(p.limb!, list);
    } else if (limb === 'arm') arms.push(p);
    else if (role === 'head' || role === 'digit' || role === 'neck') head.push(p);
    else if (role === 'spine' || role === 'chest' || role === 'hips') body.push(p);
  }
  const feet = [...legs.values()];
  if (
    feet.length === 4 &&
    body.length &&
    head.length &&
    budget >= lod.maxLod2Triangles &&
    envelope(head).max[1] > envelope(body).max[1] &&
    feet.every((group) => touches(envelope(group), envelope(body)))
  ) {
    appendQuadruped(ctx, feet, body, head);
    return;
  }
  const groups = [...feet, [...body, ...arms], head].filter((g) => g.length);
  if (!groups.length) groups.push(parts);
  const lateral = projectCardinalBasis(ctx.doc.settings.forward).right[0];
  const capacity = Math.floor(budget / 12);
  // Preserve disconnected islands within a region. Only coalesce boxes
  // across a real contact when the relative budget demands it.
  const boxes = groups.flatMap(connectedGroups);
  while (boxes.length > capacity) {
    if (!mergeContact(boxes, (p) => p.joint.limb === 'leg')) break;
  }
  for (const group of boxes) {
    let box = envelope(group);
    if (group.every((p) => p.joint.limb === 'leg')) {
      // The cuff may overhang the sole. Do not close the gap between the feet.
      const support = envelope(group.filter((p) => p.min[1] === box.min[1]));
      box = span(box, lateral, support.min[lateral], support.max[lateral]);
    }
    boxFaces(ctx, box, regionColor(ctx, group));
  }
};

const retainedPartsDocument = (
  document: ProjectDocument,
  kept: ReadonlySet<string>,
): ProjectDocument => {
  const nodes: Record<string, SceneNode> = {};
  for (const node of Object.values(document.scene.nodes))
    if (!isLodPart(node) || kept.has(node.id)) nodes[node.id] = node;
  return { ...document, scene: { ...document.scene, nodes } };
};

const bindFarVertices = (
  ctx: Lod2Ctx,
  skin: NonNullable<ModelLod2Mesh['skin']>,
  node: LodPartNode,
  animated: ReadonlySet<string>,
) => {
  const driver = findDrivingJointId(ctx.doc, node, animated);
  if (!driver) throw new Error('Missing vehicle mesh driver for ' + node.id);
  let index = skin.jointIds.indexOf(driver);
  if (index < 0) index = skin.jointIds.push(driver) - 1;
  while (skin.joints.length < ctx.positions.length / 3) skin.joints.push(index);
};

const detailSelection = (
  a: ModelBoundsAnalysis,
  budget: number,
  staticPose: boolean,
  vehicle: boolean,
) => {
  const { kept, omitted } = retainedDetails(a, budget, staticPose, vehicle);
  if (!omitted.length) return kept;
  // A small connector can join two significant parts even when it was itself pruned.
  const boxes = [...a.parts.values()]
    .filter((p) => !p.restHidden)
    .map((p) => ({ ...(p.surface ?? p.box), id: p.id }));
  for (const group of connectedGroups(boxes)) {
    if (group.some((p) => kept.has(p.id))) continue;
    const ids = new Set(group.map((p) => p.id));
    const largest = omitted.find((p) => ids.has(p.id));
    if (largest) kept.add(largest.id);
  }
  return kept;
};

const detailGroups = (doc: ProjectDocument, a: ModelBoundsAnalysis, kept: ReadonlySet<string>) => {
  const groups: Detail[][] = [];
  for (const p of a.parts.values()) {
    const node = doc.scene.nodes[p.id]!;
    if (kept.has(p.id) && isLodPart(node)) groups.push([{ ...(p.surface ?? p.box), node }]);
  }
  return groups;
};

// A short trim plate may go, but never open a new gap through a supporting post.
const reduceDetails = (groups: Detail[][], kept: Set<string>) => {
  const bounds = envelope(groups.flat());
  const supports = (p: Detail) => p.min[1] === bounds.min[1];
  const parts = groups.flat();
  for (const id of [...kept].reverse()) {
    const i = groups.findIndex((g) => g.length === 1 && g[0]!.node.id === id);
    if (i < 0) continue;
    const p = groups[i]![0]!;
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
  return mergeContact(groups, supports);
};

const appendDetails = (
  ctx: Lod2Ctx,
  groups: Detail[][],
  animated: ReadonlySet<string> | undefined,
) => {
  const skin: ModelLod2Mesh['skin'] = animated?.size ? { jointIds: [], joints: [] } : undefined;
  for (const group of groups) {
    const { node } = group[0]!;
    if (group.length > 1) boxFaces(ctx, envelope(group), regionColor(ctx, group));
    else appendLod2Prims(ctx, node, ctx.worlds.get(node.id)!);
    if (skin && animated) bindFarVertices(ctx, skin, node, animated);
  }
  return skin;
};

/** Builds a baked vertex-colored LOD2 silhouette mesh for a ProjectDocument. */
export const buildModelLod2Mesh = (
  document: ProjectDocument,
  lod: typeof MODEL_LOD,
  a: ModelBoundsAnalysis,
): ModelLod2Mesh | { required: number; budget: number } => {
  const regions = actorRegions(document, a);
  const target = Math.min(Math.floor(a.lod0TriCount * lod.targetLod1Ratio), lod.maxLod2Triangles);
  const vehicle = isVehicle(lod);
  const animated = vehicle ? collectAnimatedNodeIds(document) : undefined;
  const kept = regions
    ? new Set(regions.map((p) => p.node.id))
    : detailSelection(a, target, !animated?.size, vehicle);
  const groups = regions ? [] : detailGroups(document, a, kept);
  const budget = regions ? target : lod.maxLod2Triangles;
  const rasters: Lod2Ctx['rasters'] = new Map();
  const colorsCache: Lod2Ctx['colorsCache'] = new Map();
  // Each retry removes one complete part or joins two touching groups. Share only caches independent of occlusion.
  for (;;) {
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
    let skin: ModelLod2Mesh['skin'];
    if (regions) appendActor(ctx, regions, target, lod);
    else skin = appendDetails(ctx, groups, animated);
    const { positions, normals, colors, indices } = ctx;
    const required = indices.length / 3;
    if (required <= budget) return { skin, positions, normals, colors, indices };
    if (regions || skin || !reduceDetails(groups, kept)) return { required, budget };
  }
};
