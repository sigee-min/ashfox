import type { StudioOptions } from '../observation/contract';
import type { ProjectDocument } from '@ashfox/engine-core';

import { computeRenderedSceneBounds } from '../../../../packages/library/sdk/three/adapters/v185';
import type { CameraMode } from '../cameraPresets';
import { frameCaptureObject, requiredCaptureForward } from '../captureSurface';
import { compileModelGlbScene, type GlbModelHandle } from '../glbModel';
import { createGroundContactShadow, fitDirectionalShadowBounds } from '../viewportEnvironment';
import { createBuildCapturePlan } from './buildCaptureTimeline';
import {
  GIF_CAPTURE_HEIGHT,
  GIF_CAPTURE_WIDTH,
  createGifCaptureSurface,
  disposeGifCaptureSurface,
  encodeGifSurfaceFrame,
  finishGifCaptureSurface,
  type GifCaptureResult,
} from './gifCaptureSurface';
import { replayClipTime } from './replayTiming';

const yieldCaptureFrame = (): Promise<void> =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      window.cancelAnimationFrame(frameId);
      window.clearTimeout(timeoutId);
      resolve();
    };
    const frameId = window.requestAnimationFrame(finish);
    const timeoutId = window.setTimeout(finish, 50);
  });

const drawBuildFrameOverlay = (
  ctx: CanvasRenderingContext2D,
  label: string,
  eventIndex: number,
  eventCount: number,
  progress: number,
): void => {
  ctx.save();
  ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
  const copy = label.slice(0, 58);
  const panelW = Math.min(GIF_CAPTURE_WIDTH - 28, Math.max(184, ctx.measureText(copy).width + 24));
  ctx.fillStyle = 'rgba(10, 14, 18, 0.78)';
  ctx.beginPath();
  ctx.roundRect(14, 14, panelW, 52, 7);
  ctx.fill();
  ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = '#f0b65d';
  ctx.fillText(`REPLAY · ${eventIndex + 1}/${eventCount}`, 25, 33);
  ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = '#f1e7d2';
  ctx.fillText(copy, 25, 53);
  const trackW = GIF_CAPTURE_WIDTH - 28;
  ctx.fillStyle = 'rgba(10, 14, 18, 0.72)';
  ctx.fillRect(14, GIF_CAPTURE_HEIGHT - 10, trackW, 3);
  ctx.fillStyle = '#f0b65d';
  ctx.fillRect(
    14,
    GIF_CAPTURE_HEIGHT - 10,
    Math.max(2, trackW * Math.min(1, Math.max(0, progress))),
    3,
  );
  ctx.restore();
};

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
  if (object && node && isRevealablePart(node)) object.visible = visible && node.visible;
};

export const renderBuildGif = async (options: {
  readonly document: ProjectDocument;
  readonly studio: StudioOptions;
  readonly cameraMode: CameraMode;
}): Promise<GifCaptureResult> => {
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
    for (const frame of plan.frames) {
      const event = frame.event;
      if (frame.eventFrameIndex === 0) {
        if (event.category === 'geometry' && event.nodeId) {
          showNode(neutral, options.document, event.nodeId, true);
        } else if (event.category === 'texture' && event.nodeId) {
          showNode(neutral, options.document, event.nodeId, false);
          showNode(textured, options.document, event.nodeId, true);
        } else if (event.category === 'motion' || event.category === 'complete') {
          setRenderableVisibility(neutral, options.document, false);
          setRenderableVisibility(textured, options.document, true);
          if (event.category === 'complete') textured.poseAt(null, 0);
        }
      }
      if (event.category === 'motion') {
        textured.poseAt(
          event.clip.id,
          replayClipTime(event.clip, event.timing, frame.eventFrameIndex),
        );
      }
      encodeGifSurfaceFrame(surface, frame.delayMs, (ctx) =>
        drawBuildFrameOverlay(
          ctx,
          event.label,
          frame.eventIndex,
          plan.events.length,
          frame.progress,
        ),
      );
      await yieldCaptureFrame();
    }
    return {
      bytes: finishGifCaptureSurface(surface),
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
