import { compareText } from '@ashfox/internal-contracts';
import {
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
 * fold bakes into per-face rects) is recorded, so replaying the same bone list
 * in reverse and restoring that record recovers the canonical scene exactly.
 */

const MIRROR_SCALE: Vec3 = [-1, 1, 1];
const IDENTITY_SCALE: Vec3 = [1, 1, 1];

const neg = (value: number): number => (value === 0 ? 0 : -value);
export const isMirrorScale = (scale: Vec3): boolean =>
  scale[0] === -1 && scale[1] === 1 && scale[2] === 1;

/** Euler conjugation by diag(-1, 1, 1): X turns are kept, Y and Z reverse. */
const reflectRotation = (r: Vec3): Vec3 => [r[0], neg(r[1]), neg(r[2])];

interface Reflector {
  readonly point: (value: Vec3) => Vec3;
  readonly delta: (value: Vec3) => Vec3;
}

const reflectorAbout = (originX: number): Reflector => ({
  point: (value) => [2 * originX - value[0], value[1], value[2]],
  delta: (value) => [neg(value[0]), value[1], value[2]],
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
  node: SceneNode,
  r: Reflector,
  pivotIsPoint: boolean,
): SceneNode['transform'] => ({
  ...node.transform,
  position: r.delta(node.transform.position),
  rotation: reflectRotation(node.transform.rotation),
  pivot: pivotIsPoint ? r.point(node.transform.pivot) : node.transform.pivot,
});

const reflectBone = (bone: BoneNode, r: Reflector): BoneNode => {
  const transform = reflectTransform(bone, r, true);
  const frame = bone.canonicalFrame;
  const out: BoneNode = {
    ...bone,
    transform,
    ...(frame
      ? {
          canonicalFrame: {
            origin: [...transform.pivot],
            xAxis: [frame.xAxis[0], neg(frame.xAxis[1]), neg(frame.xAxis[2])],
            yAxis: [neg(frame.yAxis[0]), frame.yAxis[1], frame.yAxis[2]],
            zAxis: [neg(frame.zAxis[0]), frame.zAxis[1], frame.zAxis[2]],
            determinant: frame.determinant,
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
const reflectCube = (cube: Extract<CubeNode, { geometryMode: 'axis-box' }>, r: Reflector) => {
  const from = r.point(cube.bounds.to);
  const to = r.point(cube.bounds.from);
  const { uvOffset: _boxOrigin, ...rest } = cube;
  return {
    ...rest,
    transform: reflectTransform(cube, r, true),
    bounds: {
      from: [from[0], cube.bounds.from[1], cube.bounds.from[2]] as Vec3,
      to: [to[0], cube.bounds.to[1], cube.bounds.to[2]] as Vec3,
    },
    mirror: false,
    boxUv: false,
    faces: mirrorFaces(cube.faces),
  } as CubeNode;
};

const reflectNode = (node: SceneNode, r: Reflector): SceneNode => {
  if (node.kind === 'bone') return reflectBone(node, r);
  if (node.kind === 'cube' && node.geometryMode === 'axis-box') return reflectCube(node, r);
  if (node.kind === 'locator') return { ...node, transform: reflectTransform(node, r, false) };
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

interface MirrorState {
  nodes: Record<string, SceneNode>;
  animations: Record<string, ProjectDocument['animations'][string]>;
  /** Set while baking: each cube's UV mode before its first reflection. */
  cubeUv?: Record<string, FoldedCubeUv>;
}

const recordCubeUv = (state: MirrorState, node: SceneNode): void => {
  if (!state.cubeUv || node.kind !== 'cube' || node.id in state.cubeUv) return;
  state.cubeUv[node.id] = {
    boxUv: node.boxUv,
    mirror: node.mirror,
    ...(node.uvOffset ? { uvOffset: [node.uvOffset[0], node.uvOffset[1]] as Vec2 } : {}),
  };
};

const restoreCubeUv = (cube: CubeNode, uv: FoldedCubeUv): CubeNode => {
  const { uvOffset: _baked, ...rest } = cube;
  return {
    ...rest,
    boxUv: uv.boxUv,
    mirror: uv.mirror,
    ...(uv.uvOffset ? { uvOffset: [uv.uvOffset[0], uv.uvOffset[1]] as Vec2 } : {}),
  } as CubeNode;
};

const descendantIds = (nodes: Readonly<Record<string, SceneNode>>, rootId: string): string[] => {
  const children = new Map<string, string[]>();
  for (const node of Object.values(nodes)) {
    if (node.parentId === null) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node.id);
    children.set(node.parentId, list);
  }
  const out: string[] = [];
  const stack = [...(children.get(rootId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    out.push(id);
    stack.push(...(children.get(id) ?? []));
  }
  return out.sort(compareText);
};

const subtreeChannels = (state: MirrorState, ids: ReadonlySet<string>) =>
  Object.values(state.animations).flatMap((clip) =>
    Object.values(clip.channels).filter((channel) => ids.has(channel.targetNodeId)),
  );

/** Reflects one bone's subtree and toggles its own mirror scale. */
const toggleMirror = (state: MirrorState, boneId: string, scale: Vec3): void => {
  const bone = state.nodes[boneId] as BoneNode;
  const r = reflectorAbout(bone.transform.pivot[0] + bone.transform.position[0]);
  const ids = new Set(descendantIds(state.nodes, boneId));
  for (const id of ids) {
    recordCubeUv(state, state.nodes[id]!);
    state.nodes[id] = reflectNode(state.nodes[id]!, r);
  }
  // The bone's own frame changes handedness with its scale: the proper
  // rotation stays, the X axis carries the reflection (see frameLower).
  const frame = bone.canonicalFrame;
  const own: BoneNode = {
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
  sealCanonicalBoneFrame(own);
  state.nodes[boneId] = own;
  for (const [clipId, clip] of Object.entries(state.animations)) {
    if (!Object.values(clip.channels).some((channel) => ids.has(channel.targetNodeId))) continue;
    state.animations[clipId] = {
      ...clip,
      channels: Object.fromEntries(
        Object.entries(clip.channels).map(([id, channel]) => [
          id,
          ids.has(channel.targetNodeId)
            ? { ...channel, keys: channel.keys.map((key) => reflectKey(key, channel.property)) }
            : channel,
        ]),
      ),
    };
  }
};

const depth = (nodes: Readonly<Record<string, SceneNode>>, id: string): number => {
  let value = 0;
  for (let cur = nodes[id]; cur?.parentId; cur = nodes[cur.parentId]) value += 1;
  return value;
};

const withState = (document: ProjectDocument, state: MirrorState): ProjectDocument => ({
  ...document,
  scene: { ...document.scene, nodes: state.nodes },
  animations: state.animations,
});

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
  const mirrored = Object.values(document.scene.nodes)
    .filter((node) => node.kind === 'bone' && isMirrorScale(node.transform.scale))
    .map((node) => node.id)
    .sort(
      (a, b) =>
        depth(document.scene.nodes, a) - depth(document.scene.nodes, b) || compareText(a, b),
    );
  if (mirrored.length === 0) return { document, bakedBoneIds: [], cubeUv: {} };
  const state: MirrorState = {
    nodes: { ...document.scene.nodes },
    animations: { ...document.animations },
    cubeUv: {},
  };
  const baked: string[] = [];
  for (const boneId of mirrored) {
    const ids = new Set(descendantIds(state.nodes, boneId));
    const bakeable =
      [...ids].every((id) => canReflect(state.nodes[id]!)) &&
      subtreeChannels(state, ids).every((channel) => channel.rotationSpace !== 'entity');
    if (!bakeable) continue;
    toggleMirror(state, boneId, IDENTITY_SCALE);
    baked.push(boneId);
  }
  return { document: withState(document, state), bakedBoneIds: baked, cubeUv: state.cubeUv! };
};

/**
 * Replays a bake in reverse to recover the canonical mirrored frames, then restores each folded
 * cube's recorded UV mode (box UV, offset and mirror flag).
 */
export const unbakeMirroredBoneFrames = (
  document: ProjectDocument,
  bakedBoneIds: readonly string[],
  cubeUv: Readonly<Record<string, FoldedCubeUv>> = {},
): ProjectDocument => {
  if (bakedBoneIds.length === 0) return document;
  const state: MirrorState = {
    nodes: { ...document.scene.nodes },
    animations: { ...document.animations },
  };
  for (const boneId of [...bakedBoneIds].reverse()) {
    const bone = state.nodes[boneId];
    if (bone?.kind !== 'bone' || !isIdentityScale(bone.transform.scale)) {
      throw new TypeError(`Delivery mirror fold names ${boneId}, which is not a folded bone.`);
    }
    toggleMirror(state, boneId, MIRROR_SCALE);
  }
  for (const [id, uv] of Object.entries(cubeUv)) {
    const cube = state.nodes[id];
    if (cube?.kind !== 'cube') {
      throw new TypeError(`Delivery mirror fold names ${id}, which is not a folded cube.`);
    }
    state.nodes[id] = restoreCubeUv(cube, uv);
  }
  return withState(document, state);
};
