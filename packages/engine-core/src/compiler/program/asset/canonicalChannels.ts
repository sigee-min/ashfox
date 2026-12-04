import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { AnimationLoopMode, TransformChannel, TransformKeyframe } from '../../../model/motion';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import {
  NUMBER_BOUNDARY,
  addIssue,
  canonicalNumber,
  exactCompare,
  exactValue,
  hashId,
  keyVector,
  registerId,
  type Location,
} from './canonicalSupport';
import type { InstantiatedMotion, InstantiatedMotionChannel, InstantiatedMotionKey } from './ir';
import type { AssetExactNumber } from './value/contract';

/** Validated canonical timing parameters shared across motion channel lowering. */
export interface MotionTiming {
  readonly duration: number;
  readonly durationExact: AssetExactNumber;
  readonly fps: number;
  readonly loop: AnimationLoopMode;
}

interface KeyCursor {
  previousExact: AssetExactNumber | null;
  previousTime: number;
}

const isInterpolation = (value: unknown): value is TransformKeyframe['interpolation'] =>
  value === 'linear' || value === 'step' || value === 'catmullrom';

const validateKeyTiming = (
  time: number,
  timeExact: AssetExactNumber,
  timing: MotionTiming,
  cursor: KeyCursor,
  keyLocation: Location,
  diagnostics: AssetDiagnostic[],
): void => {
  const endCmp = exactCompare(timeExact, timing.durationExact);
  if (time < 0 || time > timing.duration || endCmp === null || endCmp > 0) {
    addIssue(
      diagnostics,
      keyLocation,
      'asset.motion-key-range',
      'Motion key time must lie within the declared duration.',
    );
  }
  if (cursor.previousExact !== null && exactCompare(cursor.previousExact, timeExact)! >= 0) {
    addIssue(
      diagnostics,
      keyLocation,
      'asset.motion-key-order',
      'Motion key times must be strictly increasing.',
    );
  }
  if (cursor.previousTime !== -Infinity && time <= cursor.previousTime) {
    addIssue(
      diagnostics,
      keyLocation,
      'asset.motion-key-precision',
      'Motion key times cannot collapse at the canonical numeric boundary.',
    );
  }
  cursor.previousExact = timeExact;
  cursor.previousTime = time;
};

const lowerMotionKey = (
  key: InstantiatedMotionKey,
  index: number,
  channelOwner: string,
  property: 'position' | 'rotation' | 'scale',
  timing: MotionTiming,
  cursor: KeyCursor,
  path: string,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): TransformKeyframe | null => {
  const keyLocation: Location = { path, span: key.span };
  const timeExact = exactValue(key.time);
  const time = canonicalNumber(key.time, 'second', NUMBER_BOUNDARY, keyLocation, diagnostics);
  const value = keyVector(key, property, keyLocation, diagnostics);
  if (timeExact === null || time === null || value === null) return null;
  validateKeyTiming(time, timeExact, timing, cursor, keyLocation, diagnostics);
  const keyOwner = `${channelOwner}\u0000${index}`;
  const keyId = hashId('key', keyOwner);
  if (!registerId(seenIds, keyId, keyOwner, keyLocation, 'key', diagnostics)) return null;
  if (!isInterpolation(key.interpolation)) {
    addIssue(
      diagnostics,
      keyLocation,
      'asset.motion-interpolation',
      'Motion key interpolation must be linear, step, or catmullrom.',
    );
  }
  return freeze({ id: keyId, timeSeconds: time, value, interpolation: key.interpolation });
};

const validateChannelMeta = (
  channel: InstantiatedMotionChannel,
  symbolKey: string,
  channelLocation: Location,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): Readonly<{
  readonly target: string;
  readonly property: 'position' | 'rotation' | 'scale';
  readonly channelOwner: string;
  readonly channelId: string;
}> | null => {
  const target =
    typeof channel.targetBoneId === 'string' ? semanticToId.get(channel.targetBoneId) : undefined;
  if (target === undefined) {
    addIssue(
      diagnostics,
      channelLocation,
      'asset.motion-target-missing',
      `Motion channel targets missing semantic joint "${channel.targetBoneId}".`,
    );
    return null;
  }
  const property = channel.property;
  if (property !== 'position' && property !== 'rotation' && property !== 'scale') {
    addIssue(
      diagnostics,
      channelLocation,
      'asset.motion-channel',
      'Canonical motion channels may only translate, rotate, or scale bones.',
    );
    return null;
  }
  const channelOwner = `${symbolKey}\u0000${channel.targetBoneId}\u0000${property}`;
  const channelId = hashId('channel', channelOwner);
  if (!registerId(seenIds, channelId, channelOwner, channelLocation, 'channel', diagnostics))
    return null;
  if (!Array.isArray(channel.keys) || channel.keys.length === 0) {
    addIssue(
      diagnostics,
      channelLocation,
      'asset.motion-keys',
      'Every canonical motion channel requires at least one key.',
    );
    return null;
  }
  return { target, property, channelOwner, channelId };
};

/** Validates and lowers one instantiated bone transform channel to canonical keyframes. */
export const lowerChannel = (
  channel: InstantiatedMotionChannel,
  symbolKey: string,
  timing: MotionTiming,
  path: string,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): TransformChannel | null => {
  const channelLocation: Location = { path, span: channel.span };
  const meta = validateChannelMeta(
    channel,
    symbolKey,
    channelLocation,
    semanticToId,
    seenIds,
    diagnostics,
  );
  if (meta === null) return null;
  const keys: TransformKeyframe[] = [];
  const cursor: KeyCursor = { previousExact: null, previousTime: -Infinity };
  for (let index = 0; index < channel.keys.length; index += 1) {
    const lowered = lowerMotionKey(
      channel.keys[index]!,
      index,
      meta.channelOwner,
      meta.property,
      timing,
      cursor,
      path,
      seenIds,
      diagnostics,
    );
    if (lowered !== null) keys.push(lowered);
  }
  if (new Set(keys.map((key) => key.interpolation)).size > 1) {
    throw new Error(
      `Static motion channel "${meta.channelId}" mixes interpolation (bake owns it).`,
    );
  }
  return freeze({
    id: meta.channelId,
    targetNodeId: meta.target,
    property: meta.property,
    ...(meta.property === 'rotation' ? { rotationSpace: 'bone' as const } : {}),
    keys: freeze(keys),
  });
};

/** Validates and lowers all non-baked transform channels of a static motion clip. */
export const lowerStaticChannels = (
  motion: InstantiatedMotion,
  symbolKey: string,
  timing: MotionTiming,
  location: Location,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): TransformChannel[] | null => {
  const exprCount = motion.expressions?.length ?? 0;
  if ((!Array.isArray(motion.channels) || motion.channels.length === 0) && exprCount === 0) {
    addIssue(
      diagnostics,
      location,
      'asset.motion-channels',
      'A motion requires at least one channel.',
    );
    return null;
  }
  if (!Array.isArray(motion.channels) || motion.channels.length === 0) return [];
  const channelIds = new Map<string, TransformChannel>();
  for (const channel of motion.channels) {
    const lowered = lowerChannel(
      channel,
      symbolKey,
      timing,
      location.path,
      semanticToId,
      seenIds,
      diagnostics,
    );
    if (lowered !== null) channelIds.set(lowered.id, lowered);
  }
  return [...channelIds.values()].sort((left, right) => compareText(left.id, right.id));
};
