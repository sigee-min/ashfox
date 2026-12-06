import { clipPlaybackTime, type ProjectDocument } from '@ashfox/engine-core';

import { computeRenderedSceneBounds } from '../../../../library/sdk/three/v185/bounds';
import type { CameraMode } from '../cameraPresets';
import { yieldCaptureFrame } from '../captureAbort';
import { frameCaptureObject, requiredCaptureForward } from '../captureSurface';
import { loadModelGlbScene, type GlbModelHandle } from '../glbModel';
import {
  createGroundContactShadow,
  fitDirectionalShadowBounds,
  type ViewportEnvironmentId,
} from '../viewportEnvironment';
import { BUILD_CAPTURE_FPS, createBuildCapturePlan } from './buildCaptureTimeline';
import { resolveBuildReviewClip } from './buildReviewClip';
import {
  createGifCaptureSurface,
  disposeGifCaptureSurface,
  encodeGifSurfaceFrame,
  finishGifCaptureSurface,
  gifCaptureByteLength,
  type GifCaptureResult,
  type GifCaptureSurface,
} from './gifCaptureSurface';
import { drawBuildFrameOverlay } from './gifFrameOverlay';

interface BuildGifCaptureOptions {
  readonly document: ProjectDocument;
  readonly environment: ViewportEnvironmentId;
  readonly cameraMode: CameraMode;
}

const MAX_BUILD_CAPTURE_BYTES = 32 * 1024 * 1024;

const isRevealablePart = (node: ProjectDocument['scene']['nodes'][string]): boolean =>
  node.kind === 'cube' || node.kind === 'plane';

const setRenderableVisibility = (
  model: GlbModelHandle,
  document: ProjectDocument,
  visible: boolean,
): void => {
  for (const node of Object.values(document.scene.nodes)) {
    if (!isRevealablePart(node)) continue;
    const object = model.objectsByAshfoxId.get(node.id);
    if (object) object.visible = visible && node.visible;
  }
};

const showNode = (
  model: GlbModelHandle,
  document: ProjectDocument,
  nodeId: string,
  visible: boolean,
): void => {
  const node = document.scene.nodes[nodeId];
  const object = model.objectsByAshfoxId.get(nodeId);
  if (object && node && isRevealablePart(node)) {
    object.visible = visible && node.visible;
  }
};

const applyBuildCaptureFrame = (
  frame: ReturnType<typeof createBuildCapturePlan>['frames'][number],
  document: ProjectDocument,
  neutral: GlbModelHandle,
  textured: GlbModelHandle,
): void => {
  if (frame.eventFrameIndex === 0) {
    const nodeId = frame.event.nodeId;
    if (frame.event.category === 'geometry' && nodeId) {
      showNode(neutral, document, nodeId, true);
      return;
    }
    if (frame.event.category === 'texture' && nodeId) {
      showNode(neutral, document, nodeId, false);
      showNode(textured, document, nodeId, true);
      return;
    }
    if (frame.event.category === 'motion' || frame.event.category === 'complete') {
      setRenderableVisibility(neutral, document, false);
      setRenderableVisibility(textured, document, true);
      if (frame.event.category === 'complete') {
        textured.poseAt(null, 0);
      }
    }
  }
  if (frame.event.category !== 'motion') return;
  const clip = resolveBuildReviewClip(document);
  if (!clip) return;
  textured.poseAt(
    clip.id,
    clipPlaybackTime(clip.loop, clip.durationSeconds, frame.eventFrameIndex / BUILD_CAPTURE_FPS),
  );
};

const recordBuildGifFrames = async (
  plan: ReturnType<typeof createBuildCapturePlan>,
  options: BuildGifCaptureOptions,
  surface: GifCaptureSurface,
  neutral: GlbModelHandle,
  textured: GlbModelHandle,
): Promise<Uint8Array> => {
  for (const frame of plan.frames) {
    applyBuildCaptureFrame(frame, options.document, neutral, textured);
    encodeGifSurfaceFrame(surface, (context) =>
      drawBuildFrameOverlay(
        context,
        frame.event.label,
        frame.eventIndex,
        plan.events.length,
        frame.progress,
      ),
    );
    const byteLength = gifCaptureByteLength(surface);
    if (byteLength > MAX_BUILD_CAPTURE_BYTES) {
      throw new Error(
        `Build replay produced more than ${MAX_BUILD_CAPTURE_BYTES} bytes. ` +
          'Reduce visible model detail.',
      );
    }
    await yieldCaptureFrame();
  }
  const bytes = finishGifCaptureSurface(surface);
  if (bytes.byteLength > MAX_BUILD_CAPTURE_BYTES) {
    throw new Error(
      `Build replay produced ${bytes.byteLength} bytes; the exact limit is ` +
        `${MAX_BUILD_CAPTURE_BYTES}. Reduce visible model detail.`,
    );
  }
  return bytes;
};

export const renderBuildGif = async (
  options: BuildGifCaptureOptions,
): Promise<GifCaptureResult> => {
  const plan = createBuildCapturePlan(options.document);
  let surface: GifCaptureSurface | null = null;
  let neutral: GlbModelHandle | null = null;
  let textured: GlbModelHandle | null = null;
  let groundShadow: ReturnType<typeof createGroundContactShadow> | null = null;

  try {
    surface = createGifCaptureSurface(
      options.environment,
      options.cameraMode,
      requiredCaptureForward(options.document),
    );
    [neutral, textured] = await Promise.all([
      loadModelGlbScene(options.document, {
        showTextures: false,
        untexturedColor: '#b59a74',
        preservePartNodes: true,
      }),
      loadModelGlbScene(options.document, {
        showTextures: true,
        preservePartNodes: true,
      }),
    ]);
    frameCaptureObject(surface, options.cameraMode, textured.root);
    const bounds = computeRenderedSceneBounds(textured.root);
    fitDirectionalShadowBounds(surface.scene, bounds);
    groundShadow = createGroundContactShadow(bounds, {
      studioStage: options.environment === 'studio',
    });
    setRenderableVisibility(neutral, options.document, false);
    setRenderableVisibility(textured, options.document, false);
    surface.scene.add(groundShadow.object, neutral.root, textured.root);
    const bytes = await recordBuildGifFrames(plan, options, surface, neutral, textured);
    return {
      bytes,
      width: surface.width,
      height: surface.height,
      frameCount: plan.frames.length,
      eventCount: plan.events.length,
      fps: plan.fps,
    };
  } finally {
    if (surface && groundShadow) surface.scene.remove(groundShadow.object);
    groundShadow?.dispose();
    if (surface && neutral) surface.scene.remove(neutral.root);
    if (surface && textured) surface.scene.remove(textured.root);
    neutral?.dispose();
    textured?.dispose();
    if (surface) disposeGifCaptureSurface(surface);
  }
};
