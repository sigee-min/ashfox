import { compareText } from '@ashfox/internal-contracts';
import type { Quat } from '../../../../animation/contract';
import { alignQuatHemisphere, mulQuat, slerpQuat } from '../../../../animation/quat';
import {
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from '../../../../animation/numericChannel';
import type {
  AnimationClip,
  AnimationLoopMode,
  ProjectDocument,
  SceneNode,
  TransformChannel,
  Vec3,
} from '../../../../model';
import { canonicalQuaternionFromEuler } from '../../../../model/transform';
import { effectivelyVisibleSceneNodeIds } from '../../../../sceneVisibility';
import { canonicalJsonString } from '../../../../canonicalJson';
import type { CompiledGltf } from '../build';
import { float32ToFloat16 } from './float16';
import {
  animatedNodeIds,
  findDrivingJointId,
  identityMat4,
  invertAffineMat4,
  multiplyMat4,
  trsMat4,
  type Mat4,
} from '../mesh/transform';
import { buildRestMaps, computeWorldMatrices } from '../scene';

const GLTF_UNIT_SCALE = 1 / 16;
const DEFAULT_CROWD_FPS = 30;
const TEXELS_PER_BONE = 3;
const BYTES_PER_RGBA16F = 8;
const TIME_EPSILON = 1e-6;

export interface CrowdBatClipMeta {
  readonly id: number;
  readonly startRow: number;
  readonly frameCount: number;
  readonly durationSeconds: number;
  readonly loop: AnimationLoopMode;
}

export interface CrowdBatMetadata {
  readonly schemaVersion: 1;
  readonly boneCount: number;
  readonly texelsPerBone: 3;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly format: 'rgba16f';
  readonly normalScale?: readonly [number, number, number];
  readonly clips: Readonly<Record<string, CrowdBatClipMeta>>;
}

export interface BakedCrowdBat {
  readonly binary: Uint8Array;
  readonly metadata: CrowdBatMetadata;
  readonly jsonText: string;
  readonly jointIds: readonly string[];
}

interface BakeCrowdBatOptions {
  readonly fps?: number;
  readonly force?: boolean;
}

export interface CompiledGltfSkinSource {
  readonly document: CompiledGltf['document'];
  readonly binary: CompiledGltf['binary'];
}

interface NodeRestMaps {
  readonly orderedNodes: readonly SceneNode[];
  readonly byId: ReadonlyMap<string, SceneNode>;
  readonly restTranslationById: ReadonlyMap<string, [number, number, number]>;
  readonly restRotationById: ReadonlyMap<string, [number, number, number]>;
  readonly restScaleById: ReadonlyMap<string, [number, number, number]>;
  readonly worldMatrixById: ReadonlyMap<string, Mat4>;
}

interface ResolvedCrowdSkin {
  readonly jointIds: readonly string[];
  readonly inverseBindMatrices: readonly Mat4[];
  readonly normalScale?: readonly [number, number, number];
}

interface NodeChannelSet {
  readonly position?: TransformChannel;
  readonly rotation?: TransformChannel;
  readonly scale?: TransformChannel;
}

interface ClipBakePlan {
  readonly clip: AnimationClip;
  readonly id: number;
  readonly startRow: number;
  readonly frameCount: number;
  readonly channelsByNode: ReadonlyMap<string, NodeChannelSet>;
}

const buildNodeRestMaps = (document: ProjectDocument): NodeRestMaps => {
  const visible = effectivelyVisibleSceneNodeIds(document);
  const orderedNodes = Object.values(document.scene.nodes)
    .filter((node) => visible.has(node.id))
    .sort((left, right) => compareText(left.id, right.id));
  const { restTranslationById, restRotationById, restScaleById } = buildRestMaps(
    orderedNodes,
    document,
    GLTF_UNIT_SCALE,
  );
  const worldMatrixById = computeWorldMatrices(
    orderedNodes,
    restTranslationById,
    restRotationById,
    restScaleById,
  );
  return {
    orderedNodes,
    byId: new Map(orderedNodes.map((node) => [node.id, node])),
    restTranslationById,
    restRotationById,
    restScaleById,
    worldMatrixById,
  };
};

const readCompiledInverseBindMatrices = (
  compiledGltf: CompiledGltfSkinSource,
  accessorIndex: number,
  expectedCount: number,
): Mat4[] => {
  const accessor = compiledGltf.document.accessors?.[accessorIndex];
  const view = accessor ? compiledGltf.document.bufferViews?.[accessor.bufferView] : undefined;
  if (view?.extensions?.EXT_meshopt_compression !== undefined) {
    throw new Error(
      'Cannot bake crowd BAT from meshopt-compressed inverseBindMatrices without uncompressed skin source.',
    );
  }
  const invalid =
    !accessor ||
    !view ||
    view.buffer !== 0 ||
    accessor.componentType !== 5126 ||
    accessor.type !== 'MAT4' ||
    accessor.count !== expectedCount;
  if (invalid) {
    throw new Error('Compiled glTF skin inverseBindMatrices accessor is invalid or unreadable.');
  }
  const baseOffset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  if (baseOffset + expectedCount * 64 > compiledGltf.binary.byteLength) {
    throw new Error('Compiled glTF skin inverseBindMatrices exceed binary buffer length.');
  }
  const data = new DataView(
    compiledGltf.binary.buffer,
    compiledGltf.binary.byteOffset + baseOffset,
    expectedCount * 64,
  );
  return Array.from({ length: expectedCount }, (_, j) =>
    Array.from({ length: 16 }, (__, k) => data.getFloat32(j * 64 + k * 4, true)),
  );
};

const resolveSkinNormalScale = (
  rest: NodeRestMaps,
  jointIds: readonly string[],
  ibms: readonly Mat4[],
): readonly [number, number, number] | undefined => {
  const world0 = rest.worldMatrixById.get(jointIds[0]!);
  if (!world0) return undefined;
  const dequant = multiplyMat4(world0, ibms[0]!);
  const [sx, sy, sz] = [dequant[0]!, dequant[5]!, dequant[10]!];
  if (Math.abs(sx - 1) <= 1e-4 && Math.abs(sy - 1) <= 1e-4 && Math.abs(sz - 1) <= 1e-4) {
    return undefined;
  }
  const inv = (v: number): number => (Math.abs(v) > 1e-6 ? 1 / v : 1);
  return [inv(sx), inv(sy), inv(sz)];
};

const resolveSkinFromGltf = (
  rest: NodeRestMaps,
  compiledGltf: CompiledGltfSkinSource,
): ResolvedCrowdSkin | null => {
  const skin = compiledGltf.document.skins?.[0];
  if (!skin || skin.joints.length === 0 || skin.inverseBindMatrices === undefined) return null;
  const jointIds: string[] = [];
  for (const nodeIdx of skin.joints) {
    const id = compiledGltf.document.nodes[nodeIdx]?.extras?.ashfoxId;
    if (typeof id !== 'string') return null;
    jointIds.push(id);
  }
  const ibms = readCompiledInverseBindMatrices(
    compiledGltf,
    skin.inverseBindMatrices,
    jointIds.length,
  );
  const normalScale = resolveSkinNormalScale(rest, jointIds, ibms);
  return { jointIds, inverseBindMatrices: ibms, ...(normalScale ? { normalScale } : {}) };
};

const resolveCrowdSkin = (
  document: ProjectDocument,
  rest: NodeRestMaps,
  compiledGltf?: CompiledGltfSkinSource,
): ResolvedCrowdSkin | null => {
  if (compiledGltf) {
    const fromGltf = resolveSkinFromGltf(rest, compiledGltf);
    if (fromGltf) return fromGltf;
  }
  const animated = animatedNodeIds(document);
  if (animated.size === 0) return null;
  const usedSet = new Set<string>();
  for (const node of rest.orderedNodes) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    const jointId = findDrivingJointId(document, node, animated);
    if (jointId !== null) usedSet.add(jointId);
  }
  const jointIds = rest.orderedNodes.filter((node) => usedSet.has(node.id)).map((node) => node.id);
  if (jointIds.length === 0) return null;
  const inverseBindMatrices = jointIds.map((id) => {
    const inv = invertAffineMat4(rest.worldMatrixById.get(id) ?? identityMat4());
    // Match glTF's IEEE-754 float32 inverseBindMatrices storage precision so uncompiled and compiled BATs match bit-for-bit.
    return inv.map((v) => Math.fround(v));
  });
  return { jointIds, inverseBindMatrices };
};

const sampleBakedQuatChannel = (
  channel: TransformChannel,
  restEuler: Vec3,
  timeSeconds: number,
): Quat => {
  const restQuat = [...canonicalQuaternionFromEuler(restEuler)] as Quat;
  const keys = [...channel.keys].sort((left, right) => left.timeSeconds - right.timeSeconds);
  const quats = keys.map((k) => mulQuat(restQuat, k.quaternion!));
  for (let i = 1; i < quats.length; i += 1) {
    quats[i] = alignQuatHemisphere(quats[i - 1]!, quats[i]!);
  }
  if (quats.length === 1 || timeSeconds <= keys[0]!.timeSeconds + TIME_EPSILON) {
    return quats[0]!;
  }
  const last = keys.length - 1;
  if (timeSeconds >= keys[last]!.timeSeconds - TIME_EPSILON) return quats[last]!;
  for (let i = 0; i < last; i += 1) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    if (timeSeconds > b.timeSeconds + TIME_EPSILON) continue;
    if (Math.abs(timeSeconds - b.timeSeconds) <= TIME_EPSILON) return quats[i + 1]!;
    const dt = b.timeSeconds - a.timeSeconds;
    if (a.interpolation === 'step' || dt <= TIME_EPSILON) return quats[i]!;
    const alpha = Math.min(1, Math.max(0, (timeSeconds - a.timeSeconds) / dt));
    return slerpQuat(quats[i]!, quats[i + 1]!, alpha);
  }
  return quats[last]!;
};

const sampleRotationAtTime = (
  rotChannel: TransformChannel | undefined,
  restRot: Vec3,
  timeSeconds: number,
): readonly [number, number, number, number] => {
  if (!rotChannel || rotChannel.keys.length === 0) return canonicalQuaternionFromEuler(restRot);
  if (rotChannel.keys.every((k) => k.quaternion !== undefined)) {
    return sampleBakedQuatChannel(rotChannel, restRot, timeSeconds);
  }
  return (
    sampleComposedQuaternionChannel(rotChannel, timeSeconds, restRot) ??
    canonicalQuaternionFromEuler(restRot)
  );
};

const sampleNodeChannelsAtTime = (
  id: string,
  channels: NodeChannelSet | undefined,
  rest: NodeRestMaps,
  timeSeconds: number,
): Mat4 => {
  const restPos = rest.restTranslationById.get(id) ?? [0, 0, 0];
  const restRot = rest.restRotationById.get(id) ?? [0, 0, 0];
  const restScale = rest.restScaleById.get(id) ?? [1, 1, 1];
  const pos =
    channels?.position && channels.position.keys.length > 0
      ? (sampleComposedNumericTransformChannel(channels.position, timeSeconds, {
          restValue: restPos,
          translationScale: GLTF_UNIT_SCALE,
        }) ?? restPos)
      : restPos;
  const scale =
    channels?.scale && channels.scale.keys.length > 0
      ? (sampleComposedNumericTransformChannel(channels.scale, timeSeconds, {
          restValue: restScale,
        }) ?? restScale)
      : restScale;
  return trsMat4(pos, sampleRotationAtTime(channels?.rotation, restRot, timeSeconds), scale);
};

const indexClipChannels = (clip: AnimationClip): ReadonlyMap<string, NodeChannelSet> => {
  const byNode = new Map<
    string,
    { position?: TransformChannel; rotation?: TransformChannel; scale?: TransformChannel }
  >();
  for (const channel of Object.values(clip.channels)) {
    if (channel.keys.length === 0) continue;
    const entry = byNode.get(channel.targetNodeId) ?? {};
    entry[channel.property] = channel;
    byNode.set(channel.targetNodeId, entry);
  }
  return byNode;
};

/** Evaluates world matrices for all visible scene nodes at one clip timestamp. */
const sampleClipWorldMatricesAtTime = (
  rest: NodeRestMaps,
  channelsByNode: ReadonlyMap<string, NodeChannelSet>,
  timeSeconds: number,
): ReadonlyMap<string, Mat4> => {
  const worldById = new Map<string, Mat4>();
  const resolve = (id: string): Mat4 => {
    const cached = worldById.get(id);
    if (cached) return cached;
    const node = rest.byId.get(id);
    if (!node) return identityMat4();
    const local = sampleNodeChannelsAtTime(id, channelsByNode.get(id), rest, timeSeconds);
    const world =
      node.parentId && rest.byId.has(node.parentId)
        ? multiplyMat4(resolve(node.parentId), local)
        : local;
    worldById.set(id, world);
    return world;
  };
  for (const node of rest.orderedNodes) resolve(node.id);
  return worldById;
};

const computeClipFrameCount = (durationSeconds: number, fps: number): number => {
  if (durationSeconds <= TIME_EPSILON) return 1;
  return Math.max(1, Math.ceil(durationSeconds * fps - TIME_EPSILON) + 1);
};

const writeSkinRowToBat = (
  view: DataView,
  rowIndex: number,
  width: number,
  skin: ResolvedCrowdSkin,
  worldById: ReadonlyMap<string, Mat4>,
): void => {
  for (let boneIdx = 0; boneIdx < skin.jointIds.length; boneIdx += 1) {
    const world = worldById.get(skin.jointIds[boneIdx]!) ?? identityMat4();
    const mat = multiplyMat4(world, skin.inverseBindMatrices[boneIdx]!);
    for (let row = 0; row < TEXELS_PER_BONE; row += 1) {
      const texelX = boneIdx * TEXELS_PER_BONE + row;
      const offset = (rowIndex * width + texelX) * BYTES_PER_RGBA16F;
      view.setUint16(offset, float32ToFloat16(mat[row]!), true);
      view.setUint16(offset + 2, float32ToFloat16(mat[4 + row]!), true);
      view.setUint16(offset + 4, float32ToFloat16(mat[8 + row]!), true);
      view.setUint16(offset + 6, float32ToFloat16(mat[12 + row]!), true);
    }
  }
};

const resolveBatFps = (document: ProjectDocument, options?: BakeCrowdBatOptions): number => {
  const raw = options?.fps ?? document.settings.crowdFps ?? DEFAULT_CROWD_FPS;
  if (!Number.isInteger(raw) || raw < 1 || raw > 120) {
    throw new RangeError(`Crowd BAT fps must be an integer in 1..120 (got ${String(raw)}).`);
  }
  return raw;
};

const buildClipPlans = (
  clips: readonly AnimationClip[],
  fps: number,
): { readonly plans: readonly ClipBakePlan[]; readonly totalRows: number } => {
  const plans: ClipBakePlan[] = [];
  let totalRows = 0;
  for (let id = 0; id < clips.length; id += 1) {
    const clip = clips[id]!;
    const frameCount = computeClipFrameCount(clip.durationSeconds, fps);
    plans.push({
      clip,
      id,
      startRow: totalRows,
      frameCount,
      channelsByNode: indexClipChannels(clip),
    });
    totalRows += frameCount;
  }
  return { plans, totalRows };
};

const renderBatBinary = (
  rest: NodeRestMaps,
  skin: ResolvedCrowdSkin,
  plans: readonly ClipBakePlan[],
  width: number,
  totalRows: number,
): Uint8Array => {
  const binary = new Uint8Array(width * totalRows * BYTES_PER_RGBA16F);
  const view = new DataView(binary.buffer);
  for (const plan of plans) {
    for (let f = 0; f < plan.frameCount; f += 1) {
      const t = plan.frameCount <= 1 ? 0 : (f / (plan.frameCount - 1)) * plan.clip.durationSeconds;
      const worldById = sampleClipWorldMatricesAtTime(rest, plan.channelsByNode, t);
      writeSkinRowToBat(view, plan.startRow + f, width, skin, worldById);
    }
  }
  return binary;
};

const buildBatMetadata = (
  boneCount: number,
  width: number,
  height: number,
  fps: number,
  plans: readonly ClipBakePlan[],
  normalScale?: readonly [number, number, number],
): CrowdBatMetadata => ({
  schemaVersion: 1,
  boneCount,
  texelsPerBone: 3,
  width,
  height,
  fps,
  format: 'rgba16f',
  ...(normalScale ? { normalScale } : {}),
  clips: Object.fromEntries(
    plans.map((p) => [
      p.clip.name,
      {
        id: p.id,
        startRow: p.startRow,
        frameCount: p.frameCount,
        durationSeconds: p.clip.durationSeconds,
        loop: p.clip.loop,
      } satisfies CrowdBatClipMeta,
    ]),
  ),
});

/**
 * Bakes all animated clips of a crowd-enabled model into a deterministic 3x4 affine
 * bone-matrix texture (little-endian RGBA16F) and companion metadata JSON.
 */
export const bakeModelCrowdBat = (
  document: ProjectDocument,
  compiledGltf?: CompiledGltfSkinSource,
  options?: BakeCrowdBatOptions,
): BakedCrowdBat | null => {
  if (options?.force !== true && document.settings.crowd !== true) return null;
  const rest = buildNodeRestMaps(document);
  const skin = resolveCrowdSkin(document, rest, compiledGltf);
  if (!skin) return null;
  const clips = Object.values(document.animations)
    .filter((clip) => Object.values(clip.channels).some((ch) => ch.keys.length > 0))
    .sort((left, right) => compareText(left.name, right.name) || compareText(left.id, right.id));
  if (clips.length === 0) return null;
  const fps = resolveBatFps(document, options);
  const boneCount = skin.jointIds.length;
  const width = boneCount * TEXELS_PER_BONE;
  const { plans, totalRows } = buildClipPlans(clips, fps);
  const binary = renderBatBinary(rest, skin, plans, width, totalRows);
  const metadata = buildBatMetadata(boneCount, width, totalRows, fps, plans, skin.normalScale);
  return {
    binary,
    metadata,
    jsonText: canonicalJsonString(metadata),
    jointIds: skin.jointIds,
  };
};
