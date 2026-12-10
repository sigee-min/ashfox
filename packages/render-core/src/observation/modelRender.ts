import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import { computeRenderedSceneBounds } from '../../../../library/sdk/three/adapters/v185';
import { applyCameraPreset, applySignedProjectViewPreset } from '../cameraPresets';
import { replayClipTime, STILL_FRAME_PLAN, type ReplayFramePlan } from '../capture/replayTiming';
import { type createCaptureSurface } from '../captureSurface';
import type { GlbModelHandle } from '../glbModel';
import { createGroundContactShadow, fitDirectionalShadowBounds } from '../viewportEnvironment';
import type { ViewOptions } from './contract';

type ModelPoseTarget = Pick<GlbModelHandle, 'root' | 'poseAt'>;

interface ModelFraming {
  readonly target: THREE.Vector3;
  readonly distance: number;
}

interface ModelReplayPaint {
  readonly plan: ReplayFramePlan;
  readonly onFrame: (delayMs: number) => void;
}

export const fillBackground = (
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  style: string,
): void => {
  context.clearRect(0, 0, width, height);
  if (style === 'transparent') return;
  context.fillStyle = style === 'light' ? '#eeeeee' : '#24272d';
  context.fillRect(0, 0, width, height);
  if (style !== 'checker') return;
  for (let y = 0; y < height; y += 16)
    for (let x = 0; x < width; x += 16) {
      context.fillStyle = ((x + y) / 16) % 2 ? '#bcbcbc' : '#dedede';
      context.fillRect(x, y, 16, 16);
    }
};

export const createCanvas2d = (width: number, height: number) => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('2D canvas is unavailable');
  return { canvas, context };
};

const sampleAnimatedBounds = (
  modelHandle: ModelPoseTarget,
  v: ViewOptions,
  replay: boolean,
  clip: ProjectDocument['animations'][string] | undefined,
): THREE.Box3 => {
  const bounds = new THREE.Box3();
  const sampleCount = replay && clip ? 33 : 1;
  for (let i = 0; i < sampleCount; i++) {
    const time = replay && clip ? (clip.durationSeconds * i) / 32 : v.time;
    modelHandle.poseAt(clip?.id ?? null, time);
    bounds.union(computeRenderedSceneBounds(modelHandle.root));
  }
  return bounds;
};

export const computeTargetFraming = (
  model: ProjectDocument,
  modelHandle: ModelPoseTarget,
  surface: ReturnType<typeof createCaptureSurface>,
  v: ViewOptions,
  replay: boolean,
  clip: ProjectDocument['animations'][string] | undefined,
): ModelFraming => {
  // Stable framing covers sampled poses, so motion does not pump the camera.
  const bounds = sampleAnimatedBounds(modelHandle, v, replay, clip);
  const target = bounds.getCenter(new THREE.Vector3());
  if (v.camera === 'back' || v.camera === 'bottom')
    applySignedProjectViewPreset(
      surface.camera,
      v.camera === 'back' ? 'rear' : 'down',
      bounds,
      model.settings.forward,
    );
  else applyCameraPreset(surface.camera, v.camera, bounds, model.settings.forward);
  const distance = surface.camera.position.distanceTo(target) / v.zoom;
  fitDirectionalShadowBounds(surface.scene, bounds);
  surface.scene.fog = null;
  if (v.background !== 'environment') {
    surface.scene.background = null;
    surface.renderer.setClearColor(0x000000, 0);
  }
  return { target, distance };
};

const positionFrameCamera = (
  camera: THREE.PerspectiveCamera,
  v: ViewOptions,
  replay: boolean,
  frameIndex: number,
  frames: number,
  target: THREE.Vector3,
  distance: number,
): void => {
  const useOrbit =
    v.azimuth !== undefined || v.elevation !== undefined || (replay && v.mode === 'turntable');
  if (!useOrbit) {
    camera.position.sub(target).normalize().multiplyScalar(distance).add(target);
    camera.lookAt(target);
    return;
  }
  const turntableOffset = replay && v.mode === 'turntable' ? (360 * frameIndex) / frames : 0;
  const a = THREE.MathUtils.degToRad((v.azimuth ?? 45) + turntableOffset);
  const e = THREE.MathUtils.degToRad(v.elevation ?? 20);
  camera.up.set(0, 1, 0);
  camera.position
    .copy(target)
    .add(
      new THREE.Vector3(
        Math.sin(a) * Math.cos(e),
        Math.sin(e),
        -Math.cos(a) * Math.cos(e),
      ).multiplyScalar(distance),
    );
  camera.lookAt(target);
};

const shouldAttachGroundShadow = (v: ViewOptions): boolean =>
  !v.wireframe && v.camera !== 'bottom' && (v.elevation === undefined || v.elevation >= 0);

export const paintModelFrames = (
  modelHandle: ModelPoseTarget,
  surface: ReturnType<typeof createCaptureSurface>,
  context: CanvasRenderingContext2D,
  v: ViewOptions,
  clip: ProjectDocument['animations'][string] | undefined,
  { target, distance }: ModelFraming,
  replay?: ModelReplayPaint,
): void => {
  const plan = replay?.plan ?? STILL_FRAME_PLAN;
  const bg = v.background === 'environment' ? 'transparent' : v.background;
  let groundShadow: ReturnType<typeof createGroundContactShadow> | null = null;
  if (shouldAttachGroundShadow(v)) {
    modelHandle.poseAt(clip?.id ?? null, v.time);
    groundShadow = createGroundContactShadow(computeRenderedSceneBounds(modelHandle.root), {
      studioStage: v.background === 'environment',
    });
    surface.scene.add(groundShadow.object);
  }
  try {
    for (let i = 0; i < plan.frames; i++) {
      const time = replay && clip ? replayClipTime(clip, plan, i, v.time) : v.time;
      modelHandle.poseAt(clip?.id ?? null, time);
      positionFrameCamera(
        surface.camera,
        v,
        replay !== undefined,
        i,
        plan.frames,
        target,
        distance,
      );
      surface.renderer.render(surface.scene, surface.camera);
      fillBackground(context, v.width, v.height, bg);
      context.drawImage(surface.renderCanvas, 0, 0);
      replay?.onFrame(plan.delaysMs[i]!);
    }
  } finally {
    if (groundShadow) {
      surface.scene.remove(groundShadow.object);
      groundShadow.dispose();
    }
  }
};
