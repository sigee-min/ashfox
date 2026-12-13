import type { ProjectDocument } from '@ashfox/engine-core';

import { computeRenderedSceneBounds } from '../../../../packages/library/sdk/three/adapters/v185';
import type { CameraMode } from '../cameraPresets';
import { yieldCaptureFrame } from '../captureAbort';
import { frameCaptureObject, requiredCaptureForward } from '../captureSurface';
import { compileModelGlbScene, type GlbModelHandle } from '../glbModel';
import {
  createGroundContactShadow,
  fitDirectionalShadowBounds,
  type StudioOptions,
} from '../viewportEnvironment';
import { createBuildCapturePlan } from './buildCaptureTimeline';
import {
  createGifCaptureSurface,
  disposeGifCaptureSurface,
  encodeGifSurfaceFrame,
  finishGifCaptureSurface,
  type GifCaptureResult,
  type GifCaptureSurface,
} from './gifCaptureSurface';
import { drawBuildFrameOverlay } from './gifFrameOverlay';
import { replayClipTime } from './replayTiming';

interface BuildGifCaptureOptions {
  readonly document: ProjectDocument;
  readonly studio: StudioOptions;
  readonly cameraMode: CameraMode;
}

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
  const event = frame.event;
  if (frame.eventFrameIndex === 0) {
    if (event.category === 'geometry' && event.nodeId) {
      showNode(neutral, document, event.nodeId, true);
      return;
    }
    if (event.category === 'texture' && event.nodeId) {
      showNode(neutral, document, event.nodeId, false);
      showNode(textured, document, event.nodeId, true);
      return;
    }
    if (event.category === 'motion' || event.category === 'complete') {
      setRenderableVisibility(neutral, document, false);
      setRenderableVisibility(textured, document, true);
      if (event.category === 'complete') {
        textured.poseAt(null, 0);
      }
    }
  }
  if (event.category === 'motion') {
    textured.poseAt(event.clip.id, replayClipTime(event.clip, event.timing, frame.eventFrameIndex));
  }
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
    encodeGifSurfaceFrame(surface, frame.delayMs, (context) =>
      drawBuildFrameOverlay(
        context,
        frame.event.label,
        frame.eventIndex,
        plan.events.length,
        frame.progress,
      ),
    );
    await yieldCaptureFrame();
  }
  return finishGifCaptureSurface(surface);
};

export const renderBuildGif = async (
  options: BuildGifCaptureOptions,
): Promise<GifCaptureResult> => {
  const plan = createBuildCapturePlan(options.document);
  const surface = createGifCaptureSurface(
    options.studio,
    options.cameraMode,
    requiredCaptureForward(options.document),
  );
  const compiled = compileModelGlbScene(options.document, { preservePartNodes: true });
  const modelLoads = [
    compiled.then((load) => load({ showTextures: false, untexturedColor: '#b59a74' })),
    compiled.then((load) => load({ showTextures: true })),
  ] as const;
  let groundShadow: ReturnType<typeof createGroundContactShadow> | null = null;

  try {
    const [neutral, textured] = await Promise.all(modelLoads);
    frameCaptureObject(surface, options.cameraMode, textured.root);
    const bounds = computeRenderedSceneBounds(textured.root);
    fitDirectionalShadowBounds(surface.scene, bounds);
    groundShadow = createGroundContactShadow(bounds, {
      studioStage: options.studio.backdrop === 'sky',
    });
    setRenderableVisibility(neutral, options.document, false);
    setRenderableVisibility(textured, options.document, false);
    surface.scene.add(groundShadow.object, neutral.root, textured.root);
    surface.environment.prepare(neutral.root);
    surface.environment.prepare(textured.root);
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
    if (groundShadow) surface.scene.remove(groundShadow.object);
    groundShadow?.dispose();
    // A load can still fulfill after Promise.all rejects.
    for (const load of await Promise.allSettled(modelLoads)) {
      if (load.status === 'fulfilled') {
        surface.scene.remove(load.value.root);
        load.value.dispose();
      }
    }
    disposeGifCaptureSurface(surface);
  }
};
