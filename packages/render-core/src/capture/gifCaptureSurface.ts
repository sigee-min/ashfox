import type { ProjectForwardDirection } from '@ashfox/engine-core';

import type { CameraMode } from '../cameraPresets';
import type { ViewportEnvironmentId } from '../viewportEnvironment';
import {
  createCaptureSurface,
  disposeCaptureSurface,
  renderCaptureSurface,
  type CaptureDimensions,
  type CaptureSurface,
} from '../captureSurface';
import { BUILD_CAPTURE_FPS } from './buildCaptureTimeline';
import { GifFrameRecorder } from './gifRecorder';

export const GIF_CAPTURE_WIDTH = 640;
export const GIF_CAPTURE_HEIGHT = 360;

export interface GifCaptureSurface extends CaptureSurface {
  outputContext: CanvasRenderingContext2D;
  recorder: GifFrameRecorder;
}

export interface GifCaptureResult extends CaptureDimensions {
  bytes: Uint8Array;
  frameCount: number;
  eventCount: number;
  fps: number;
}

type GifFrameOverlay = (context: CanvasRenderingContext2D) => void;

export const createGifCaptureSurface = (
  environmentId: ViewportEnvironmentId,
  cameraMode: CameraMode,
  forward?: ProjectForwardDirection,
): GifCaptureSurface => {
  const outputCanvas = window.document.createElement('canvas');
  outputCanvas.width = GIF_CAPTURE_WIDTH;
  outputCanvas.height = GIF_CAPTURE_HEIGHT;
  const outputContext = outputCanvas.getContext('2d', {
    willReadFrequently: true,
  });
  if (!outputContext) {
    throw new Error('GIF capture canvas is unavailable.');
  }

  return {
    ...createCaptureSurface({
      width: GIF_CAPTURE_WIDTH,
      height: GIF_CAPTURE_HEIGHT,
      environment: environmentId,
      cameraMode,
      forward,
    }),
    outputContext,
    recorder: new GifFrameRecorder({
      width: GIF_CAPTURE_WIDTH,
      height: GIF_CAPTURE_HEIGHT,
      oneBitAlpha: false,
    }),
  };
};

export const encodeGifSurfaceFrame = (
  surface: GifCaptureSurface,
  overlay?: GifFrameOverlay,
): void => {
  renderCaptureSurface(surface);
  surface.outputContext.clearRect(0, 0, GIF_CAPTURE_WIDTH, GIF_CAPTURE_HEIGHT);
  surface.outputContext.drawImage(
    surface.renderCanvas,
    0,
    0,
    GIF_CAPTURE_WIDTH,
    GIF_CAPTURE_HEIGHT,
  );
  overlay?.(surface.outputContext);
  surface.recorder.addFrame(surface.outputContext, 1000 / BUILD_CAPTURE_FPS);
};

export const finishGifCaptureSurface = (surface: GifCaptureSurface): Uint8Array =>
  surface.recorder.finish();

export const gifCaptureByteLength = (surface: GifCaptureSurface): number =>
  surface.recorder.byteLength();

export const disposeGifCaptureSurface = (surface: GifCaptureSurface): void => {
  disposeCaptureSurface(surface);
};
