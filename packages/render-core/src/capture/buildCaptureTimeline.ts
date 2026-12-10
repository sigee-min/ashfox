import type { AnimationClip, ProjectDocument, SceneNode } from '@ashfox/engine-core';
import { effectivelyVisibleSceneNodeIds } from '@ashfox/engine-core';

import { resolveBuildReviewClip } from './buildReviewClip';
import { planReplayFrames, requestedReplayFrameCount, type ReplayFramePlan } from './replayTiming';

export const BUILD_CAPTURE_FPS = 10;
const BUILD_HOLD_DELAY_MS = 1000 / BUILD_CAPTURE_FPS;
const MAX_BUILD_CAPTURE_FRAMES = 300;

interface BuildHoldEvent {
  readonly id: string;
  readonly category: 'start' | 'geometry' | 'texture' | 'complete';
  readonly label: string;
  readonly nodeId: string | null;
  readonly holdFrames: number;
}

interface BuildMotionEvent {
  readonly id: 'motion';
  readonly category: 'motion';
  readonly label: string;
  readonly clip: AnimationClip;
  readonly timing: ReplayFramePlan;
}

type BuildCaptureEvent = BuildHoldEvent | BuildMotionEvent;

interface BuildCaptureFrame {
  readonly index: number;
  readonly eventIndex: number;
  readonly eventFrameIndex: number;
  readonly event: BuildCaptureEvent;
  readonly delayMs: number;
  readonly progress: number;
}

interface BuildCapturePlan {
  readonly fps: number;
  readonly events: readonly BuildCaptureEvent[];
  readonly frames: readonly BuildCaptureFrame[];
}

const renderableNodes = (
  document: ProjectDocument,
): readonly Extract<SceneNode, { kind: 'cube' | 'plane' }>[] => {
  const effectivelyVisible = effectivelyVisibleSceneNodeIds(document);
  return Object.values(document.scene.nodes).filter(
    (node): node is Extract<SceneNode, { kind: 'cube' | 'plane' }> =>
      effectivelyVisible.has(node.id) && (node.kind === 'cube' || node.kind === 'plane'),
  );
};

const nodeHasTexture = (node: Extract<SceneNode, { kind: 'cube' | 'plane' }>): boolean =>
  Object.values(node.faces).some((face) => face.enabled && face.textureId !== null);

const event = (
  id: string,
  category: BuildHoldEvent['category'],
  label: string,
  nodeId: string | null,
  holdFrames: number,
): BuildHoldEvent =>
  Object.freeze({
    id,
    category,
    label,
    nodeId,
    holdFrames,
  });

const buildRevealEvents = (document: ProjectDocument): BuildHoldEvent[] => {
  const nodes = renderableNodes(document);
  if (nodes.length === 0) {
    throw new Error('Build replay requires visible model geometry.');
  }
  const events = [event('start', 'start', 'Start from an empty scene', null, 5)];
  for (const node of nodes) {
    events.push(
      event(`geometry:${node.id}`, 'geometry', `Place ${node.kind} · ${node.id}`, node.id, 1),
    );
  }
  for (const node of nodes) {
    if (!nodeHasTexture(node)) continue;
    events.push(event(`texture:${node.id}`, 'texture', `Apply texture · ${node.id}`, node.id, 1));
  }
  return events;
};

const buildEvents = (document: ProjectDocument): readonly BuildCaptureEvent[] => {
  const reveals = buildRevealEvents(document);
  const complete = event('complete', 'complete', 'Build complete', null, 15);
  const clip = resolveBuildReviewClip(document);
  const motionFrames = clip
    ? requestedReplayFrameCount(clip.durationSeconds, BUILD_CAPTURE_FPS)
    : 0;
  const requestedFrames =
    reveals.reduce((total, current) => total + current.holdFrames, complete.holdFrames) +
    motionFrames;
  if (requestedFrames > MAX_BUILD_CAPTURE_FRAMES) {
    throw new Error(
      `Build replay needs ${requestedFrames} frames; the exact limit is ` +
        `${MAX_BUILD_CAPTURE_FRAMES}. Reduce explicit renderable elements.`,
    );
  }
  const events: BuildCaptureEvent[] = reveals;
  if (clip) {
    events.push(
      Object.freeze({
        id: 'motion',
        category: 'motion',
        label: 'Activate canonical authored idle motion',
        clip,
        timing: planReplayFrames(clip.durationSeconds, BUILD_CAPTURE_FPS),
      }),
    );
  }
  events.push(complete);
  return Object.freeze(events);
};

export const createBuildCapturePlan = (document: ProjectDocument): BuildCapturePlan => {
  const events = buildEvents(document);
  const frames: BuildCaptureFrame[] = [];
  for (const [eventIndex, current] of events.entries()) {
    const frameCount = current.category === 'motion' ? current.timing.frames : current.holdFrames;
    for (let eventFrameIndex = 0; eventFrameIndex < frameCount; eventFrameIndex += 1) {
      frames.push({
        index: frames.length,
        eventIndex,
        eventFrameIndex,
        event: current,
        delayMs:
          current.category === 'motion'
            ? current.timing.delaysMs[eventFrameIndex]
            : BUILD_HOLD_DELAY_MS,
        progress: 0,
      });
    }
  }
  const lastFrameIndex = Math.max(1, frames.length - 1);
  return Object.freeze({
    fps: BUILD_CAPTURE_FPS,
    events,
    frames: Object.freeze(
      frames.map((frame) =>
        Object.freeze({
          ...frame,
          progress: frame.index / lastFrameIndex,
        }),
      ),
    ),
  });
};
