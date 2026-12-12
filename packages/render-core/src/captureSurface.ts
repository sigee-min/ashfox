import * as THREE from 'three';

import type { ProjectDocument, ProjectForwardDirection } from '@ashfox/engine-core';

import type { CameraMode } from './cameraPresets';
import { applyCameraPreset } from './cameraPresets';
import {
  createStudioEnvironment,
  type StudioOptions,
  type StudioEnvironment,
} from './viewportEnvironment';

export interface CaptureDimensions {
  width: number;
  height: number;
}

interface CaptureSurfaceSharedOptions extends CaptureDimensions {
  studio: StudioOptions;
  forward?: ProjectForwardDirection;
}

/** Deterministic exports must use the explicit authored forward, never a camera default. */
export const requiredCaptureForward = (document: ProjectDocument): ProjectForwardDirection =>
  document.settings.forward;

type CaptureSurfaceOptions = Readonly<
  CaptureSurfaceSharedOptions & {
    cameraMode: CameraMode;
  }
>;

export interface CaptureSurface extends CaptureDimensions {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderCanvas: HTMLCanvasElement;
  environment: StudioEnvironment;
  forward: ProjectForwardDirection;
}

const createRenderer = (
  canvas: HTMLCanvasElement,
  dimensions: CaptureDimensions,
): THREE.WebGLRenderer => {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    alpha: true,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(1);
  renderer.setSize(dimensions.width, dimensions.height, false);
  return renderer;
};

export const createCaptureSurface = (options: CaptureSurfaceOptions): CaptureSurface => {
  const renderCanvas = window.document.createElement('canvas');
  const renderer = createRenderer(renderCanvas, options);
  const scene = new THREE.Scene();

  const camera = new THREE.PerspectiveCamera(42, options.width / options.height, 0.05, 300);
  const forward = options.forward ?? 'north';
  applyCameraPreset(camera, options.cameraMode, undefined, forward);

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

export const renderCaptureSurface = (surface: CaptureSurface): void => {
  surface.environment.render(surface.camera);
};

export const disposeCaptureSurface = (surface: CaptureSurface): void => {
  surface.environment.dispose();
  surface.renderer.dispose();
};
