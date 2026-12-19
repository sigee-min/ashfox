import type { AnimationClip, ProjectDocument, SceneNode } from '@ashfox/engine-core';
import { effectivelyVisibleSceneNodeIds } from '@ashfox/engine-core';

import { resolveBuildReviewClip } from './buildReviewClip';
import { planReplayFrames, requestedReplayFrameCount, type ReplayFramePlan } from './replayTiming';

const BUILD_CAPTURE_FPS = 10;
const BUILD_HOLD_DELAY_MS = 1000 / BUILD_CAPTURE_FPS;
const MAX_BUILD_CAPTURE_FRAMES = 300;

type BuildCaptureEvent =
  | {
      readonly id: string;
      readonly category: 'start' | 'geometry' | 'texture' | 'complete';
      readonly label: string;
      readonly nodeId: string | null;
      readonly holdFrames: number;
    }
  | {
      readonly id: 'motion';
      readonly category: 'motion';
      readonly label: string;
      readonly clip: AnimationClip;
      readonly timing: ReplayFramePlan;
    };

const holdEvent = (
  id: string,
  category: 'start' | 'geometry' | 'texture' | 'complete',
  label: string,
  nodeId: string | null,
  holdFrames: number,
): BuildCaptureEvent => Object.freeze({ id, category, label, nodeId, holdFrames });

export const createBuildCapturePlan = (document: ProjectDocument) => {
  const effectivelyVisible = effectivelyVisibleSceneNodeIds(document);
  const nodes = Object.values(document.scene.nodes).filter(
    (node): node is Extract<SceneNode, { kind: 'cube' | 'plane' }> =>
      effectivelyVisible.has(node.id) && (node.kind === 'cube' || node.kind === 'plane'),
  );
  if (nodes.length === 0) throw new Error('Build replay requires visible model geometry.');
  const events: BuildCaptureEvent[] = [
    holdEvent('start', 'start', 'Start from an empty scene', null, 5),
    ...nodes.map((n) =>
      holdEvent(`geometry:${n.id}`, 'geometry', `Place ${n.kind} · ${n.id}`, n.id, 1),
    ),
    ...nodes
      .filter((n) => Object.values(n.faces).some((face) => face.enabled && face.textureId !== null))
      .map((n) => holdEvent(`texture:${n.id}`, 'texture', `Apply texture · ${n.id}`, n.id, 1)),
  ];
  const complete = holdEvent('complete', 'complete', 'Build complete', null, 15);
  const clip = resolveBuildReviewClip(document);
  const motionFrames = clip
    ? requestedReplayFrameCount(clip.durationSeconds, BUILD_CAPTURE_FPS)
    : 0;
  const requestedFrames =
    events.reduce(
      (total, cur) => total + (cur.category === 'motion' ? cur.timing.frames : cur.holdFrames),
      15,
    ) + motionFrames;
  if (requestedFrames > MAX_BUILD_CAPTURE_FRAMES) {
    throw new Error(
      `Build replay needs ${requestedFrames} frames; the exact limit is ` +
        `${MAX_BUILD_CAPTURE_FRAMES}. Reduce explicit renderable elements.`,
    );
  }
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
  const frozenEvents = Object.freeze(events);
  const frames: {
    index: number;
    eventIndex: number;
    eventFrameIndex: number;
    event: BuildCaptureEvent;
    delayMs: number;
    progress: number;
  }[] = [];
  for (const [eventIndex, current] of frozenEvents.entries()) {
    const frameCount = current.category === 'motion' ? current.timing.frames : current.holdFrames;
    for (let eventFrameIndex = 0; eventFrameIndex < frameCount; eventFrameIndex += 1) {
      frames.push({
        index: frames.length,
        eventIndex,
        eventFrameIndex,
        event: current,
        delayMs:
          current.category === 'motion'
            ? current.timing.delaysMs[eventFrameIndex]!
            : BUILD_HOLD_DELAY_MS,
        progress: 0,
      });
    }
  }
  const lastFrameIndex = Math.max(1, frames.length - 1);
  return Object.freeze({
    fps: BUILD_CAPTURE_FPS,
    events: frozenEvents,
    frames: Object.freeze(
      frames.map((frame) => Object.freeze({ ...frame, progress: frame.index / lastFrameIndex })),
    ),
  });
};
