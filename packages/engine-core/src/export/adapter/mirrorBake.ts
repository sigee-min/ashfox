import { compareText } from '@ashfox/internal-contracts';
import {
  nodeOrigin,
  sealCanonicalBoneFrame,
  type AnimationScalar,
  type AnimationVec3,
  type BoneNode,
  type CubeFace,
  type CubeFaces,
  type CubeNode,
  type ProjectDocument,
  type SceneNode,
  type TransformChannel,
  type TransformKeyframe,
  type Vec2,
  type Vec3,
} from '../../model';
import { isIdentityScale } from '../../math/vec3';

/**
 * Minecraft actor rigs have no bone scale, so a left-handed (determinant -1)
 * socket or joint frame, lowered to bone scale [-1, 1, 1], is folded into the
 * bone's descendants: every descendant coordinate is reflected across the
 * bone's local X plane. World-space geometry is unchanged. The reflection is
 * an involution on geometry, and each folded cube's authored UV mode (which the
 * fold bakes into per-face rects) is recorded, so inverting the same bone list
 * and restoring that record recovers the canonical scene.
 *
 * Nested reflections all act on X, so any stack of them composes into one
 * signed shift. Each pass therefore visits a node once, parent first, however
 * many mirrored bones enclose it.
 */

type CanonicalFrame = NonNullable<BoneNode['canonicalFrame']>;

const MIRROR_SCALE: Vec3 = [-1, 1, 1];
const IDENTITY_SCALE: Vec3 = [1, 1, 1];

const neg = (value: number): number => (value === 0 ? 0 : -value);
export const isMirrorScale = (scale: Vec3): boolean =>
  scale[0] === -1 && scale[1] === 1 && scale[2] === 1;

/** Euler conjugation by diag(-1, 1, 1): X turns are kept, Y and Z reverse. */
const reflectRotation = (r: Vec3): Vec3 => [r[0], neg(r[1]), neg(r[2])];

/** Composed X reflections of every folded bone above a node: x -> shift - x, or x + shift. */
interface Fold {
  readonly flipped: boolean;
  readonly shift: number;
}

const foldPoint = (value: Vec3, fold: Fold): Vec3 => [
  fold.flipped ? fold.shift - value[0] : value[0] + fold.shift,
  value[1],
  value[2],
];

const invertFold = (fold: Fold): Fold =>
  fold.flipped ? fold : { flipped: false, shift: -fold.shift };

/** Adds a folded bone's own plane, read from its baked transform, below the folds enclosing it. */
const nestFold = (outer: Fold | undefined, bone: SceneNode): Fold => ({
  flipped: !outer?.flipped,
  shift: 2 * nodeOrigin(bone)[0] - (outer?.shift ?? 0),
});

/** Same face mirror as the compiler's uv_mirror_x: U flips, east/west swap, quarter turns reverse. */
const mirrorFace = (face: CubeFace): CubeFace => {
  const cullFace =
    face.cullFace === 'east' ? 'west' : face.cullFace === 'west' ? 'east' : face.cullFace;
  const rotation =
    face.rotation === 90 ? 270 : face.rotation === 270 ? 90 : (face.rotation ?? undefined);
  return {
    ...face,
    ...(face.uv ? { uv: [face.uv[2], face.uv[1], face.uv[0], face.uv[3]] } : {}),
    ...(rotation !== undefined ? { rotation } : {}),
    ...(cullFace !== undefined ? { cullFace } : {}),
  };
};

const mirrorFaces = (faces: CubeFaces): CubeFaces => ({
  north: mirrorFace(faces.north),
  south: mirrorFace(faces.south),
  east: mirrorFace(faces.west),
  west: mirrorFace(faces.east),
  up: mirrorFace(faces.up),
  down: mirrorFace(faces.down),
});

const reflectTransform = (
  { transform }: SceneNode,
  fold: Fold,
  pivotIsPoint: boolean,
): SceneNode['transform'] => ({
  ...transform,
  ...(fold.flipped
    ? {
        position: [neg(transform.position[0]), transform.position[1], transform.position[2]],
        rotation: reflectRotation(transform.rotation),
      }
    : {}),
  pivot: pivotIsPoint ? foldPoint(transform.pivot, fold) : transform.pivot,
});

const reflectAxes = (frame: CanonicalFrame): Pick<CanonicalFrame, 'xAxis' | 'yAxis' | 'zAxis'> => ({
  xAxis: [frame.xAxis[0], neg(frame.xAxis[1]), neg(frame.xAxis[2])],
  yAxis: [neg(frame.yAxis[0]), frame.yAxis[1], frame.yAxis[2]],
  zAxis: [neg(frame.zAxis[0]), frame.zAxis[1], frame.zAxis[2]],
});

const reflectBone = (bone: BoneNode, fold: Fold): BoneNode => {
  const transform = reflectTransform(bone, fold, true);
  const frame = bone.canonicalFrame;
  const out: BoneNode = {
    ...bone,
    transform,
    ...(frame
      ? {
          canonicalFrame: {
            ...frame,
            ...(fold.flipped ? reflectAxes(frame) : {}),
            origin: [...transform.pivot],
            rotation: [...transform.rotation],
          },
        }
      : {}),
  };
  sealCanonicalBoneFrame(out);
  return out;
};

/**
 * Box UV is exact only unmirrored, so a reflected box-UV cube leaves box UV and carries its
 * mirror baked into the explicit per-face rects, as the compiler lowers any mirrored cube.
 */
const reflectCube = (cube: Extract<CubeNode, { geometryMode: 'axis-box' }>, fold: Fold) => {
  const { from, to } = cube.bounds;
  const { uvOffset: _boxOrigin, ...rest } = cube;
  return {
    ...rest,
    transform: reflectTransform(cube, fold, true),
    bounds: {
      from: [foldPoint(fold.flipped ? to : from, fold)[0], from[1], from[2]] as Vec3,
      to: [foldPoint(fold.flipped ? from : to, fold)[0], to[1], to[2]] as Vec3,
    },
    mirror: false,
    boxUv: false,
    faces: fold.flipped ? mirrorFaces(cube.faces) : cube.faces,
  } as CubeNode;
};

const reflectNode = (node: SceneNode, fold: Fold): SceneNode => {
  if (node.kind === 'bone') return reflectBone(node, fold);
  if (node.kind === 'cube' && node.geometryMode === 'axis-box') return reflectCube(node, fold);
  if (node.kind === 'locator') return { ...node, transform: reflectTransform(node, fold, false) };
  throw new TypeError(`Mirror bake cannot reflect ${node.kind} node ${node.id}.`);
};

const canReflect = (node: SceneNode): boolean =>
  node.kind === 'bone' ||
  node.kind === 'locator' ||
  (node.kind === 'cube' && node.geometryMode === 'axis-box');

/** Inner source of a balanced `-(...)` wrapper, so negation stays an involution. */
const negatedInner = (source: string): string | null => {
  if (!source.startsWith('-(') || !source.endsWith(')')) return null;
  let open = 0;
  for (let i = 1; i < source.length; i += 1) {
    if (source[i] === '(') open += 1;
    else if (source[i] === ')' && (open -= 1) === 0 && i !== source.length - 1) return null;
  }
  return open === 0 ? source.slice(2, -1) : null;
};

const negScalar = (value: AnimationScalar): AnimationScalar =>
  typeof value === 'number'
    ? neg(value)
    : { kind: 'molang', source: negatedInner(value.source) ?? `-(${value.source})` };

const reflectVec = (value: AnimationVec3, property: TransformChannel['property']): AnimationVec3 =>
  property === 'position'
    ? [negScalar(value[0]), value[1], value[2]]
    : property === 'rotation'
      ? [value[0], negScalar(value[1]), negScalar(value[2])]
      : value;

const reflectKey = (key: TransformKeyframe, property: TransformChannel['property']) => ({
  ...key,
  value: reflectVec(key.value, property),
  ...(key.preValue ? { preValue: reflectVec(key.preValue, property) } : {}),
  ...(key.postValue ? { postValue: reflectVec(key.postValue, property) } : {}),
  ...(key.quaternion && property === 'rotation'
    ? {
        quaternion: [
          key.quaternion[0],
          neg(key.quaternion[1]),
          neg(key.quaternion[2]),
          key.quaternion[3],
        ] as const,
      }
    : {}),
});

/** A folded cube's authored UV mode, which the fold replaces with explicit per-face rects. */
export interface FoldedCubeUv {
  readonly boxUv: boolean;
  readonly mirror: boolean;
  readonly uvOffset?: Vec2;
}

const cubeUvRecord = (cube: CubeNode): FoldedCubeUv => ({
  boxUv: cube.boxUv,
  mirror: cube.mirror,
  ...(cube.uvOffset ? { uvOffset: [cube.uvOffset[0], cube.uvOffset[1]] as Vec2 } : {}),
});

const restoreCubeUv = (cube: CubeNode, uv: FoldedCubeUv): CubeNode => {
  const { uvOffset: _baked, ...rest } = cube;
  return {
    ...rest,
    boxUv: uv.boxUv,
    mirror: uv.mirror,
    ...(uv.uvOffset ? { uvOffset: [uv.uvOffset[0], uv.uvOffset[1]] as Vec2 } : {}),
  } as CubeNode;
};

/** Scene nodes in parent-first order with their depths, built once per bake or unbake. */
interface SceneHierarchy {
  readonly order: readonly SceneNode[];
  readonly depths: ReadonlyMap<string, number>;
}

const indexHierarchy = (nodes: Readonly<Record<string, SceneNode>>): SceneHierarchy => {
  const order: SceneNode[] = [];
  const depths = new Map<string, number>();
  for (const start of Object.values(nodes)) {
    const chain = new Set<SceneNode>();
    let node: SceneNode | undefined = start;
    while (node && !depths.has(node.id)) {
      if (chain.has(node)) throw new TypeError(`Mirror bake found a parent cycle at ${node.id}.`);
      chain.add(node);
      node = node.parentId === null ? undefined : nodes[node.parentId];
    }
    let depth = node ? depths.get(node.id)! + 1 : 0;
    for (const entry of [...chain].reverse()) {
      depths.set(entry.id, depth);
      order.push(entry);
      depth += 1;
    }
  }
  return { order, depths };
};

/** Nodes with a descendant, or a descendant's channel, that the reflection cannot express. */
const blockedAncestors = (
  order: readonly SceneNode[],
  animations: ProjectDocument['animations'],
): ReadonlySet<string> => {
  const entityTargets = new Set<string>();
  for (const clip of Object.values(animations)) {
    for (const channel of Object.values(clip.channels)) {
      if (channel.rotationSpace === 'entity') entityTargets.add(channel.targetNodeId);
    }
  }
  const blocked = new Set<string>();
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const node = order[i]!;
    if (node.parentId === null) continue;
    if (blocked.has(node.id) || entityTargets.has(node.id) || !canReflect(node)) {
      blocked.add(node.parentId);
    }
  }
  return blocked;
};

/**
 * Sets a folded bone's own scale. Its frame changes handedness with that scale: the proper
 * rotation stays, the X axis carries the reflection (see frameLower).
 */
const toggleBone = (bone: BoneNode, scale: Vec3): BoneNode => {
  const frame = bone.canonicalFrame;
  const out: BoneNode = {
    ...bone,
    transform: { ...bone.transform, scale: [...scale] },
    ...(frame
      ? {
          canonicalFrame: {
            ...frame,
            xAxis: [neg(frame.xAxis[0]), neg(frame.xAxis[1]), neg(frame.xAxis[2])],
            determinant: frame.determinant === 1 ? -1 : 1,
          },
        }
      : {}),
  };
  sealCanonicalBoneFrame(out);
  return out;
};

const reflectClips = (
  animations: ProjectDocument['animations'],
  flipped: ReadonlySet<string>,
): ProjectDocument['animations'] =>
  Object.fromEntries(
    Object.entries(animations).map(([clipId, clip]) => {
      const channels = Object.entries(clip.channels);
      if (!channels.some(([, channel]) => flipped.has(channel.targetNodeId))) return [clipId, clip];
      const reflected = channels.map(([id, channel]) => [
        id,
        flipped.has(channel.targetNodeId)
          ? { ...channel, keys: channel.keys.map((key) => reflectKey(key, channel.property)) }
          : channel,
      ]);
      return [clipId, { ...clip, channels: Object.fromEntries(reflected) }];
    }),
  );

/** One node after its enclosing folds, and the folds its children inherit. */
interface FoldStep {
  readonly node: SceneNode;
  readonly below: Fold | undefined;
}

type FoldNode = (node: SceneNode, outer: Fold | undefined, listed: boolean) => FoldStep;

// Both directions read a fold plane from the bone's baked transform, so they compose equal shifts.
const bakeNode: FoldNode = (node, outer, listed) => {
  const baked = outer ? reflectNode(node, outer) : node;
  if (!listed || baked.kind !== 'bone') return { node: baked, below: outer };
  return { node: toggleBone(baked, IDENTITY_SCALE), below: nestFold(outer, baked) };
};

const unbakeNode: FoldNode = (node, outer, listed) => {
  const restored = outer ? reflectNode(node, invertFold(outer)) : node;
  if (!listed || restored.kind !== 'bone') return { node: restored, below: outer };
  return { node: toggleBone(restored, MIRROR_SCALE), below: nestFold(outer, node) };
};

/** Folds or unfolds every listed bone in one parent-first pass. */
const foldScene = (
  document: ProjectDocument,
  order: readonly SceneNode[],
  boneIds: ReadonlySet<string>,
  foldNode: FoldNode,
): { readonly document: ProjectDocument; readonly folded: readonly SceneNode[] } => {
  const nodes: Record<string, SceneNode> = { ...document.scene.nodes };
  const foldBelow = new Map<string, Fold>();
  const flipped = new Set<string>();
  const folded: SceneNode[] = [];
  for (const node of order) {
    const outer = node.parentId === null ? undefined : foldBelow.get(node.parentId);
    if (outer) folded.push(node);
    if (outer?.flipped) flipped.add(node.id);
    const step = foldNode(node, outer, boneIds.has(node.id));
    nodes[node.id] = step.node;
    if (step.below) foldBelow.set(node.id, step.below);
  }
  return {
    document: {
      ...document,
      scene: { ...document.scene, nodes },
      animations: reflectClips(document.animations, flipped),
    },
    folded,
  };
};

/**
 * Folds every bakeable mirrored bone frame into geometry, top-down. A bone
 * whose subtree holds nodes or channels the reflection cannot express keeps
 * its mirror scale, so the actor target check still rejects it explicitly.
 */
export const bakeMirroredBoneFrames = (
  document: ProjectDocument,
): {
  readonly document: ProjectDocument;
  readonly bakedBoneIds: readonly string[];
  readonly cubeUv: Readonly<Record<string, FoldedCubeUv>>;
} => {
  const mirrored = Object.values(document.scene.nodes).filter(
    (node) => node.kind === 'bone' && isMirrorScale(node.transform.scale),
  );
  if (mirrored.length === 0) return { document, bakedBoneIds: [], cubeUv: {} };
  const { order, depths } = indexHierarchy(document.scene.nodes);
  const blocked = blockedAncestors(order, document.animations);
  const bakedBoneIds = mirrored
    .map((node) => node.id)
    .filter((id) => !blocked.has(id))
    .sort((a, b) => depths.get(a)! - depths.get(b)! || compareText(a, b));
  if (bakedBoneIds.length === 0) return { document, bakedBoneIds, cubeUv: {} };
  const bake = foldScene(document, order, new Set(bakedBoneIds), bakeNode);
  const cubeUv = Object.fromEntries(
    bake.folded
      .filter((node) => node.kind === 'cube')
      .sort((a, b) => compareText(a.id, b.id))
      .map((cube) => [cube.id, cubeUvRecord(cube)]),
  );
  return { document: bake.document, bakedBoneIds, cubeUv };
};

/** The recorded bones, each of which must name one folded bone exactly once. */
const foldedBoneSet = (
  nodes: Readonly<Record<string, SceneNode>>,
  bakedBoneIds: readonly string[],
): ReadonlySet<string> => {
  const bones = new Set<string>();
  for (const boneId of bakedBoneIds) {
    const bone = nodes[boneId];
    if (bone?.kind !== 'bone' || !isIdentityScale(bone.transform.scale) || bones.has(boneId)) {
      throw new TypeError(`Delivery mirror fold names ${boneId}, which is not a folded bone.`);
    }
    bones.add(boneId);
  }
  return bones;
};

/**
 * Inverts a bake to recover the canonical mirrored frames, then restores each folded
 * cube's recorded UV mode (box UV, offset and mirror flag).
 */
export const unbakeMirroredBoneFrames = (
  document: ProjectDocument,
  bakedBoneIds: readonly string[],
  cubeUv: Readonly<Record<string, FoldedCubeUv>> = {},
): ProjectDocument => {
  if (bakedBoneIds.length === 0) return document;
  const bones = foldedBoneSet(document.scene.nodes, bakedBoneIds);
  const { order } = indexHierarchy(document.scene.nodes);
  const unbaked = foldScene(document, order, bones, unbakeNode).document;
  const nodes: Record<string, SceneNode> = { ...unbaked.scene.nodes };
  for (const [id, uv] of Object.entries(cubeUv)) {
    const cube = nodes[id];
    if (cube?.kind !== 'cube') {
      throw new TypeError(`Delivery mirror fold names ${id}, which is not a folded cube.`);
    }
    nodes[id] = restoreCubeUv(cube, uv);
  }
  return { ...unbaked, scene: { ...unbaked.scene, nodes } };
};
