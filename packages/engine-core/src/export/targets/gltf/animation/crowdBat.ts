import {
  GAME_WIRE_LIMITS,
  type GameCrowdClip,
  type GameCrowdMeta,
} from '../../../../../../library/sdk/spec/gameNested';
import { compareText } from '@ashfox/internal-contracts';
import type { Quat } from '../../../../animation/contract';
import { alignQuatHemisphere, mulQuat, slerpQuat } from '../../../../animation/quat';
import {
  prepareComposedNumericTransformChannel,
  prepareComposedQuaternionChannel,
} from '../../../../animation/numericChannel';
import {
  collectAnimatedNodeIds,
  type AnimationClip,
  type ProjectDocument,
  type SceneNode,
  type TransformChannel,
  type Vec3,
} from '../../../../model';
import { canonicalQuaternionFromEuler } from '../../../../model/transform';
import { effectivelyVisibleSceneNodeIds } from '../../../../sceneVisibility';
import { canonicalJsonString } from '../../../../canonicalJson';
import { ProjectExportError } from '../../../contract';
import type { CompiledGltf } from '../contract';
import {
  BYTES_PER_RGBA16F,
  planCrowdBatLayout,
  TEXELS_PER_BONE,
  TIME_EPSILON,
  type CrowdBatLayout,
} from './crowdLayout';
import { expressionSlotName, isSecondFrame } from '../../../../model/expression';
import { float32ToFloat16 } from './float16';
import {
  identityMat4,
  invertAffineMat4,
  multiplyMat4,
  trsMat4,
  type Mat4,
} from '../../../../math/affine';
import { findDrivingJointId } from '../mesh/transform';
import { buildRestMaps, computeWorldMatrices } from '../scene';

const GLTF_UNIT_SCALE = 1 / 16;
const DEFAULT_CROWD_FPS = 30;

const panelGroups = (ids: readonly string[], nodes: ReadonlyMap<string, SceneNode>) => {
  const groups = new Map<string, number[]>();
  ids.forEach((id, index) => {
    const node = nodes.get(id);
    const slot = node ? expressionSlotName(node) : null;
    if (slot === null) return;
    const key = JSON.stringify([slot, isSecondFrame(node!)]);
    (groups.get(key) ?? (groups.set(key, []), groups.get(key)!)).push(index);
  });
  return [...groups.values()].filter((group) => group.length > 1);
};

const writePanelLookup = (
  binary: Uint8Array,
  layout: CrowdBatLayout,
  groups: readonly (readonly number[])[],
) => {
  if (!groups.length) return;
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const { width, height, affineRows: frames } = layout;
  const digit = (value: number) => float32ToFloat16((value & 255) / 256);
  for (const [index, group] of groups.entries()) {
    const base = (width + index) * frames;
    for (const bone of group) {
      const off = ((height - 1) * width + bone * TEXELS_PER_BONE) * BYTES_PER_RGBA16F;
      view.setUint16(off, digit(base), true);
      view.setUint16(off + 2, digit(base >> 8), true);
      view.setUint16(off + 4, float32ToFloat16(-GAME_WIRE_LIMITS.crowdBatVersion), true);
      view.setUint16(off + 6, digit(base >> 16), true);
    }
    for (let frame = 0; frame < frames; frame++) {
      const row = frame * width;
      const active = group.find((bone) => {
        const off = (row + bone * TEXELS_PER_BONE) * BYTES_PER_RGBA16F;
        return (
          view.getUint16(off, true) !== 0 ||
          view.getUint16(off + 2, true) !== 0 ||
          view.getUint16(off + 4, true) !== 0
        );
      });
      if (active === undefined) continue;
      const off = (base + frame) * BYTES_PER_RGBA16F;
      view.setUint16(off, digit(active), true);
      view.setUint16(off + 2, digit(active >> 8), true);
      view.setUint16(off + 4, float32ToFloat16(1), true);
    }
  }
};

export type CrowdBatMetadata = GameCrowdMeta;

export interface BakedCrowdBat {
  readonly binary: Uint8Array;
  readonly metadata: CrowdBatMetadata;
  readonly jsonText: string;
  readonly jointIds: readonly string[];
}

interface BakeCrowdBatOptions {
  readonly fps?: number;
  readonly force?: boolean;
  readonly requiredClips?: readonly string[];
}

interface CompiledGltfSkinSource {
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
  return {
    jointIds,
    inverseBindMatrices: ibms,
    ...(normalScale ? { normalScale } : {}),
  };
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
  const animated = collectAnimatedNodeIds(document, true);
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

interface CrowdRotationKey {
  readonly timeSeconds: number;
  readonly interpolation: TransformChannel['keys'][number]['interpolation'];
  readonly quaternion: Quat | undefined;
}

// Find the first segment end whose epsilon window contains the query. The
// BAT exporter snaps to the next key within this window, including STEP keys.
const findBatSegmentEnd = (keys: readonly CrowdRotationKey[], time: number): number => {
  let lo = 1;
  let hi = keys.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (time > keys[mid]!.timeSeconds + TIME_EPSILON) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const prepareBakedRotation = (
  keys: CrowdRotationKey[],
  restQuat: Quat,
): ((time: number) => Quat) => {
  keys.sort((left, right) => left.timeSeconds - right.timeSeconds);
  const quats = keys.map((k) => mulQuat(restQuat, k.quaternion!));
  for (let i = 1; i < quats.length; i += 1) {
    quats[i] = alignQuatHemisphere(quats[i - 1]!, quats[i]!);
  }
  const last = keys.length - 1;
  return (time) => {
    if (last === 0 || time <= keys[0]!.timeSeconds + TIME_EPSILON) return quats[0]!;
    if (time >= keys[last]!.timeSeconds - TIME_EPSILON) return quats[last]!;
    const end = findBatSegmentEnd(keys, time);
    const a = keys[end - 1]!;
    const b = keys[end]!;
    if (Math.abs(time - b.timeSeconds) <= TIME_EPSILON) return quats[end]!;
    const dt = b.timeSeconds - a.timeSeconds;
    if (a.interpolation === 'step' || dt <= TIME_EPSILON) return quats[end - 1]!;
    const alpha = Math.min(1, Math.max(0, (time - a.timeSeconds) / dt));
    return slerpQuat(quats[end - 1]!, quats[end]!, alpha);
  };
};

const prepareRotation = (
  channel: TransformChannel | undefined,
  restRot: Vec3,
): ((time: number) => Quat) => {
  const restQuat = canonicalQuaternionFromEuler(restRot);
  if (!channel || channel.keys.length === 0) return () => restQuat;
  const keys = channel.keys.map((k) => ({
    timeSeconds: k.timeSeconds,
    interpolation: k.interpolation,
    quaternion: k.quaternion,
  }));
  if (keys.every((k) => k.quaternion !== undefined)) {
    return prepareBakedRotation(keys, restQuat);
  }
  const sample = prepareComposedQuaternionChannel(channel, restRot);
  return (time) => sample?.(time) ?? restQuat;
};

type NodeMatrixSampler = (time: number) => Mat4;

const prepareNodeSampler = (
  id: string,
  channels: NodeChannelSet | undefined,
  rest: NodeRestMaps,
  local: number[],
): NodeMatrixSampler => {
  const restPos = rest.restTranslationById.get(id) ?? [0, 0, 0];
  const restRot = rest.restRotationById.get(id) ?? [0, 0, 0];
  // The inverse bind uses unit scale even for hidden variants. A clip
  // without a visibility channel must still retain the authored rest pose.
  const restScale = channels?.scale
    ? (rest.restScaleById.get(id) ?? ([1, 1, 1] as const))
    : rest.byId.get(id)!.transform.scale;
  const pos =
    channels?.position &&
    prepareComposedNumericTransformChannel(channels.position, {
      restValue: restPos,
      translationScale: GLTF_UNIT_SCALE,
    });
  const scale =
    channels?.scale &&
    prepareComposedNumericTransformChannel(channels.scale, {
      restValue: restScale,
    });
  const rotation = prepareRotation(channels?.rotation, restRot);
  const sample = (time: number) =>
    trsMat4(pos?.(time) ?? restPos, rotation(time), scale?.(time) ?? restScale, local);
  if (channels) return sample;
  const fixed = sample(0);
  return () => fixed;
};

const indexClipChannels = (clip: AnimationClip): ReadonlyMap<string, NodeChannelSet> => {
  const byNode = new Map<
    string,
    {
      position?: TransformChannel;
      rotation?: TransformChannel;
      scale?: TransformChannel;
    }
  >();
  for (const channel of Object.values(clip.channels)) {
    if (channel.keys.length === 0) continue;
    const entry = byNode.get(channel.targetNodeId) ?? {};
    entry[channel.property] = channel;
    byNode.set(channel.targetNodeId, entry);
  }
  return byNode;
};

// Resolve ancestors once, in parent-first order. Every step writes into a
// stable matrix so shared parents and joint output slots need no frame map.
const prepareClipPose = (rest: NodeRestMaps, clip: AnimationClip, jointIds: readonly string[]) => {
  const channels = indexClipChannels(clip);
  const worlds = new Map<string, Mat4>();
  const steps: ((time: number) => void)[] = [];
  const resolve = (id: string): Mat4 => {
    const known = worlds.get(id);
    if (known) return known;
    const node = rest.byId.get(id);
    if (!node) return identityMat4();
    const parent = node.parentId ? resolve(node.parentId) : null;
    const world = new Array<number>(16);
    const local = prepareNodeSampler(
      id,
      channels.get(id),
      rest,
      parent ? new Array<number>(16) : world,
    );
    if (parent) steps.push((time) => multiplyMat4(parent, local(time), world));
    else steps.push(local);
    worlds.set(id, world);
    return world;
  };
  const joints = jointIds.map(resolve);
  return (time: number) => {
    for (const step of steps) step(time);
    return joints;
  };
};

const writeSkinRowToBat = (
  view: DataView,
  rowIndex: number,
  width: number,
  skin: ResolvedCrowdSkin,
  joints: readonly Mat4[],
  mat: number[],
): void => {
  for (let boneIdx = 0; boneIdx < skin.jointIds.length; boneIdx += 1) {
    multiplyMat4(joints[boneIdx]!, skin.inverseBindMatrices[boneIdx]!, mat);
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

const renderBatBinary = (
  rest: NodeRestMaps,
  skin: ResolvedCrowdSkin,
  layout: CrowdBatLayout,
): Uint8Array => {
  const binary = new Uint8Array(layout.byteLength);
  const view = new DataView(binary.buffer);
  for (const { clip, startRow, frameCount } of layout.clips) {
    const pose = prepareClipPose(rest, clip, skin.jointIds);
    const scratch = new Array<number>(16);
    for (let f = 0; f < frameCount; f += 1) {
      const t = frameCount <= 1 ? 0 : (f / (frameCount - 1)) * clip.durationSeconds;
      writeSkinRowToBat(view, startRow + f, layout.width, skin, pose(t), scratch);
    }
  }
  return binary;
};

const buildBatMetadata = (
  layout: CrowdBatLayout,
  normalScale?: readonly [number, number, number],
): CrowdBatMetadata => ({
  schemaVersion: GAME_WIRE_LIMITS.crowdBatVersion,
  boneCount: layout.boneCount,
  texelsPerBone: TEXELS_PER_BONE,
  width: layout.width,
  height: layout.height,
  fps: layout.fps,
  format: 'rgba16f',
  ...(normalScale ? { normalScale } : {}),
  clips: Object.fromEntries(
    layout.clips.map(({ clip, id, startRow, frameCount }) => [
      clip.name,
      {
        id,
        startRow,
        frameCount,
        durationSeconds: clip.durationSeconds,
        loop: clip.loop,
      } satisfies GameCrowdClip,
    ]),
  ),
});

const selectCrowdClips = (
  document: ProjectDocument,
  requiredClips?: readonly string[],
): readonly AnimationClip[] => {
  const animated = Object.values(document.animations)
    .filter((clip) => Object.values(clip.channels).some((ch) => ch.keys.length > 0))
    .sort((left, right) => compareText(left.name, right.name) || compareText(left.id, right.id));
  if (!requiredClips?.length) return animated;
  const required = [...new Set(requiredClips)].sort(compareText);
  const byName = new Map<string, AnimationClip>();
  for (const clip of animated) {
    if (!byName.has(clip.name)) byName.set(clip.name, clip);
  }
  const missing = required.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    const modelName = document.name || 'model';
    throw new ProjectExportError('Crowd BAT export is missing required clip(s).', [
      {
        code: 'format.unsupported_data',
        severity: 'error',
        message: `Model "${modelName}" is missing required animated clip(s): ${missing.join(', ')}.`,
        path: 'animations',
        fix: 'Add the required animated motion clips before baking the crowd BAT.',
      },
    ]);
  }
  return required.map((name) => byName.get(name)!);
};

/**
 * Bakes animated clips of a crowd-enabled model into a deterministic 3x4 affine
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
  const clips = selectCrowdClips(document, options?.requiredClips);
  if (clips.length === 0) return null;
  const panels = panelGroups(skin.jointIds, rest.byId);
  const layout = planCrowdBatLayout(
    clips,
    resolveBatFps(document, options),
    skin.jointIds.length,
    panels.length,
  );
  const binary = renderBatBinary(rest, skin, layout);
  writePanelLookup(binary, layout, panels);
  const metadata = buildBatMetadata(layout, skin.normalScale);
  return {
    binary,
    metadata,
    jsonText: canonicalJsonString(metadata),
    jointIds: skin.jointIds,
  };
};
