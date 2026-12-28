import type { StudioOptions } from './observation/contract';
import * as THREE from 'three';

import type { ProjectDocument, ProjectForwardDirection } from '@ashfox/engine-core';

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

/** Deterministic exports must use the explicit authored forward, never a camera default. */
export const requiredCaptureForward = (document: ProjectDocument): ProjectForwardDirection =>
  document.settings.forward;

export interface CaptureSurface extends CaptureDimensions {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderCanvas: HTMLCanvasElement;
  environment: StudioEnvironment;
  readonly ground: ReturnType<typeof createCaptureGround>;
  forward: ProjectForwardDirection;
  readonly focusTarget: THREE.Vector3;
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

const createCaptureGround = () => {
  let shadow: ReturnType<typeof createGroundContactShadow> | undefined;
  let stage: boolean | undefined;
  return {
    place(bounds: THREE.Box3, studioStage: boolean) {
      if (!shadow || stage !== studioStage) {
        shadow?.dispose();
        shadow = createGroundContactShadow(bounds, { studioStage });
        stage = studioStage;
      } else {
        shadow.update(bounds);
      }
      return shadow.object;
    },
    dispose() {
      shadow?.dispose();
    },
  };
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
    focusTarget: new THREE.Vector3(),
    environment,
    ground: createCaptureGround(),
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
  surface.focusTarget.copy(target);
  const offset = surface.camera.position
    .clone()
    .sub(target)
    .multiplyScalar(CAPTURE_FRAME_DISTANCE_SCALE);
  surface.camera.position.copy(target).add(offset);
  surface.camera.lookAt(target);
  surface.camera.updateProjectionMatrix();
};

export const renderCaptureSurface = (surface: CaptureSurface): void => {
  surface.environment.render(surface.camera, 0, surface.focusTarget);
};

export const disposeCaptureSurface = (surface: CaptureSurface): void => {
  surface.ground.dispose();
  surface.environment.dispose();
  surface.renderer.dispose();
};
