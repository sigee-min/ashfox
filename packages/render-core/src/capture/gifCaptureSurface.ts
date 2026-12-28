import type { ProjectForwardDirection } from '@ashfox/engine-core';

import type { CameraMode } from '../cameraPresets';
import type { StudioOptions } from '../observation/contract';
import {
  createCanvas2d,
  createCaptureSurface,
  type CaptureDimensions,
  type CaptureSurface,
} from '../captureSurface';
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
  studio: StudioOptions,
  cameraMode: CameraMode,
  forward?: ProjectForwardDirection,
): GifCaptureSurface => ({
  ...createCaptureSurface({
    width: GIF_CAPTURE_WIDTH,
    height: GIF_CAPTURE_HEIGHT,
    studio,
    cameraMode,
    forward,
  }),
  outputContext: createCanvas2d(GIF_CAPTURE_WIDTH, GIF_CAPTURE_HEIGHT).context,
  recorder: new GifFrameRecorder({
    width: GIF_CAPTURE_WIDTH,
    height: GIF_CAPTURE_HEIGHT,
    oneBitAlpha: false,
  }),
});

export const encodeGifSurfaceFrame = (
  surface: GifCaptureSurface,
  delayMs: number,
  overlay?: GifFrameOverlay,
): void => {
  surface.environment.render(surface.camera);
  surface.outputContext.clearRect(0, 0, GIF_CAPTURE_WIDTH, GIF_CAPTURE_HEIGHT);
  surface.outputContext.drawImage(
    surface.renderCanvas,
    0,
    0,
    GIF_CAPTURE_WIDTH,
    GIF_CAPTURE_HEIGHT,
  );
  overlay?.(surface.outputContext);
  surface.recorder.addFrame(surface.outputContext, delayMs);
};
