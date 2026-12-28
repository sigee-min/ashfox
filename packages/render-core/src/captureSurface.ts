import type { StudioOptions } from './observation/contract';
import * as THREE from 'three';

import type { ProjectForwardDirection } from '@ashfox/engine-core';

import type { CameraMode } from './cameraPresets';
import { applyCameraPreset } from './cameraPresets';
import {
  createStudioEnvironment,
  createGroundContactShadow,
  type StudioEnvironment,
} from './viewportEnvironment';

export interface CaptureDimensions {
  width: number;
  height: number;
}

export const createCanvas2d = (width: number, height: number) => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('2D canvas is unavailable');
  return { canvas, context };
};

export interface CaptureSurface extends CaptureDimensions {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderCanvas: HTMLCanvasElement;
  environment: StudioEnvironment;
  readonly ground: ReturnType<typeof createGroundContactShadow>;
  forward: ProjectForwardDirection;
}

const captureCamera = (
  width: number,
  height: number,
  cameraMode: CameraMode,
  forward: ProjectForwardDirection,
) => {
  const camera = new THREE.PerspectiveCamera(42, width / height, 0.05, 300);
  applyCameraPreset(camera, cameraMode, undefined, forward);
  return camera;
};

// A fresh camera resets focus and exposure while retaining the mounted look.
export const resetCaptureView = (
  surface: CaptureSurface,
  { width, height }: CaptureDimensions,
  intent: StudioOptions['resolvedCamera'],
) => {
  if (surface.width !== width || surface.height !== height) {
    surface.renderer.setSize(width, height, false);
    surface.width = width;
    surface.height = height;
  }
  surface.camera = captureCamera(width, height, 'perspective', surface.forward);
  surface.environment.setCamera(surface.camera, intent);
};

export const createCaptureSurface = (
  options: Readonly<
    CaptureDimensions & {
      studio: StudioOptions;
      cameraMode: CameraMode;
      forward?: ProjectForwardDirection;
    }
  >,
): CaptureSurface => {
  const renderCanvas = window.document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({
    canvas: renderCanvas,
    antialias: false,
    alpha: true,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(1);
  renderer.setSize(options.width, options.height, false);
  const scene = new THREE.Scene();
  const forward = options.forward ?? 'north';
  const camera = captureCamera(options.width, options.height, options.cameraMode, forward);
  let environment: StudioEnvironment;
  try {
    environment = createStudioEnvironment(renderer, scene, camera, options.studio);
  } catch (error) {
    renderer.dispose();
    throw error;
  }
  return {
    renderer,
    scene,
    camera,
    renderCanvas,
    forward,
    environment,
    ground: createGroundContactShadow(),
    width: options.width,
    height: options.height,
  };
};

const CAPTURE_FRAME_DISTANCE_SCALE = 0.82;

export const frameCaptureObject = (
  surface: CaptureSurface,
  cameraMode: CameraMode,
  object: THREE.Object3D,
): void => {
  const target = applyCameraPreset(surface.camera, cameraMode, object, surface.forward);
  const offset = surface.camera.position
    .clone()
    .sub(target)
    .multiplyScalar(CAPTURE_FRAME_DISTANCE_SCALE);
  surface.camera.position.copy(target).add(offset);
  surface.camera.lookAt(target);
  surface.camera.updateProjectionMatrix();
};

export const disposeCaptureSurface = (surface: CaptureSurface): void => {
  surface.ground.dispose();
  surface.environment.dispose();
  surface.renderer.dispose();
};
