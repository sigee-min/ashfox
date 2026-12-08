import { compareText } from '@ashfox/internal-contracts';
import {
  nodeOrigin,
  sealCanonicalBoneFrame,
  type AnimationScalar,
  type AnimationVec3,
  type AxisCubeNode,
  type BoneNode,
  type CubeFace,
  type CubeFaces,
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
 * an involution on geometry up to rounding. Each folded cube's authored UV mode
 * (which the fold bakes into per-face rects) and X bounds (which rounding can
 * narrow) are recorded, so inverting the same bone list and restoring that
 * record recovers the canonical scene with exact cube bounds.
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

/**
 * Composed X reflections of every folded bone above a node: x -> 2 * half - x, or x + 2 * half.
 * Half the shift is stored because the whole shift can overflow while every coordinate is finite.
 */
interface Fold {
  readonly flipped: boolean;
  readonly half: number;
}

const foldX = (x: number, fold: Fold): number =>
  2 * (fold.flipped ? fold.half - x / 2 : x / 2 + fold.half);

/** Folded X bounds in ascending order: an odd stack of reflections swaps the two sides. */
const foldSpan = ([low, high]: Vec2, fold: Fold): Vec2 =>
  fold.flipped ? [foldX(high, fold), foldX(low, fold)] : [foldX(low, fold), foldX(high, fold)];

const invertFold = (fold: Fold): Fold =>
  fold.flipped ? fold : { flipped: false, half: -fold.half };

/** Adds a folded bone's own plane, read from its baked transform, below the folds enclosing it. */
const nestFold = (outer: Fold | undefined, bone: SceneNode): Fold => ({
  flipped: !outer?.flipped,
  half: nodeOrigin(bone)[0] - (outer?.half ?? 0),
});

const spanX = ({ bounds }: AxisCubeNode): Vec2 => [bounds.from[0], bounds.to[0]];

const withSpanX = (
  { from, to }: AxisCubeNode['bounds'],
  [low, high]: Vec2,
): AxisCubeNode['bounds'] => ({
  from: [low, from[1], from[2]],
  to: [high, to[1], to[2]],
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
  pivot: pivotIsPoint
    ? [foldX(transform.pivot[0], fold), transform.pivot[1], transform.pivot[2]]
    : transform.pivot,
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
const reflectCube = (cube: AxisCubeNode, fold: Fold): AxisCubeNode => {
  const { uvOffset: _boxOrigin, ...rest } = cube;
  return {
    ...rest,
    transform: reflectTransform(cube, fold, true),
    bounds: withSpanX(cube.bounds, foldSpan(spanX(cube), fold)),
    mirror: false,
    boxUv: false,
    faces: fold.flipped ? mirrorFaces(cube.faces) : cube.faces,
  };
};

const isAxisCube = (node: SceneNode): node is AxisCubeNode =>
  node.kind === 'cube' && node.geometryMode === 'axis-box';

const reflectNode = (node: SceneNode, fold: Fold): SceneNode => {
  if (node.kind === 'bone') return reflectBone(node, fold);
  if (isAxisCube(node)) return reflectCube(node, fold);
  if (node.kind === 'locator') return { ...node, transform: reflectTransform(node, fold, false) };
  throw new TypeError(`Mirror bake cannot reflect ${node.kind} node ${node.id}.`);
};

const canReflect = (node: SceneNode): boolean =>
  node.kind === 'bone' || node.kind === 'locator' || isAxisCube(node);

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

/** What a fold cannot recover from a baked cube: its authored UV mode and exact X bounds. */
export interface FoldedCube {
  readonly boxUv: boolean;
  readonly mirror: boolean;
  readonly uvOffset?: Vec2;
  readonly spanX: Vec2;
}

const cubeRecord = (cube: AxisCubeNode): FoldedCube => ({
  boxUv: cube.boxUv,
  mirror: cube.mirror,
  ...(cube.uvOffset ? { uvOffset: [cube.uvOffset[0], cube.uvOffset[1]] as Vec2 } : {}),
  spanX: spanX(cube),
});

/**
 * Restores a recorded cube. Its X bounds apply only while they still fold onto the baked ones, so
 * a delivery view whose geometry changed is judged by that geometry, not by the record.
 */
const restoreCube = (
  cube: AxisCubeNode,
  baked: AxisCubeNode,
  fold: Fold,
  record: FoldedCube,
): AxisCubeNode => {
  const { uvOffset: _baked, ...rest } = cube;
  const [low, high] = foldSpan(record.spanX, fold);
  const current = low === baked.bounds.from[0] && high === baked.bounds.to[0];
  return {
    ...rest,
    bounds: current ? withSpanX(cube.bounds, record.spanX) : cube.bounds,
    boxUv: record.boxUv,
    mirror: record.mirror,
    ...(record.uvOffset ? { uvOffset: [record.uvOffset[0], record.uvOffset[1]] as Vec2 } : {}),
  };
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

const unbakeNode =
  (cubes: ReadonlyMap<string, FoldedCube>): FoldNode =>
  (node, outer, listed) => {
    const restored = outer ? reflectNode(node, invertFold(outer)) : node;
    const record = cubes.get(node.id);
    if (outer && record && isAxisCube(node) && isAxisCube(restored)) {
      return { node: restoreCube(restored, node, outer, record), below: outer };
    }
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
  readonly cubes: Readonly<Record<string, FoldedCube>>;
} => {
  const mirrored = Object.values(document.scene.nodes).filter(
    (node) => node.kind === 'bone' && isMirrorScale(node.transform.scale),
  );
  if (mirrored.length === 0) return { document, bakedBoneIds: [], cubes: {} };
  const { order, depths } = indexHierarchy(document.scene.nodes);
  const blocked = blockedAncestors(order, document.animations);
  const bakedBoneIds = mirrored
    .map((node) => node.id)
    .filter((id) => !blocked.has(id))
    .sort((a, b) => depths.get(a)! - depths.get(b)! || compareText(a, b));
  if (bakedBoneIds.length === 0) return { document, bakedBoneIds, cubes: {} };
  const bake = foldScene(document, order, new Set(bakedBoneIds), bakeNode);
  const cubes = Object.fromEntries(
    bake.folded
      .filter(isAxisCube)
      .sort((a, b) => compareText(a.id, b.id))
      .map((cube) => [cube.id, cubeRecord(cube)]),
  );
  return { document: bake.document, bakedBoneIds, cubes };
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
 * cube's recorded UV mode (box UV, offset and mirror flag) and exact X bounds.
 */
export const unbakeMirroredBoneFrames = (
  document: ProjectDocument,
  bakedBoneIds: readonly string[],
  cubes: Readonly<Record<string, FoldedCube>> = {},
): ProjectDocument => {
  if (bakedBoneIds.length === 0) return document;
  const bones = foldedBoneSet(document.scene.nodes, bakedBoneIds);
  const { order } = indexHierarchy(document.scene.nodes);
  const records = new Map(Object.entries(cubes));
  const unbaked = foldScene(document, order, bones, unbakeNode(records));
  const foldedCubes = new Set(unbaked.folded.filter(isAxisCube).map((cube) => cube.id));
  for (const id of records.keys()) {
    if (!foldedCubes.has(id)) {
      throw new TypeError(`Delivery mirror fold names ${id}, which is not a folded cube.`);
    }
  }
  return unbaked.document;
};
