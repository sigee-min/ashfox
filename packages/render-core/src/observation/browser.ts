import { encodeBase64Bytes } from '@ashfox/internal-contracts';
import {
  MODEL_BUILD_PREVIEW_CONTRACT,
  isModelBuildCamera,
  validateCapturePreview,
  validateModelBuildPreview,
  type DeclaredAssetKind,
  type ProjectDocument,
} from '@ashfox/engine-core';
import { createCaptureSurface, disposeCaptureSurface } from '../captureSurface';
import { GifFrameRecorder } from '../capture/gifRecorder';
import { renderBuildGif } from '../capture/renderBuildGif';
import {
  planReplayFrames,
  requestedReplayFrameCount,
  STILL_FRAME_PLAN,
} from '../capture/replayTiming';
import { loadModelGlbScene, type ModelEquipmentInput, type ModelGlbMetaOptions } from '../glbModel';
import type { StructureObservationPayload } from '../glbStruct';
import type { VfxObservationPayload } from '../glbVfx';
import { WorldObservationRenderer } from '../worldRender';
import type { StudioView, ViewOptions, WorldObservationPayload } from './contract';
import {
  computeTargetFraming,
  createCanvas2d,
  fillBackground,
  paintModelFrames,
} from './modelRender';
import { captureStructureGif, captureStructureObservation } from './structSheet';
import { captureModelFlipbook, captureVfxMedia } from './vfxSheet';

interface Payload {
  readonly studio?: StudioView['studio'];
  readonly twilight?: StudioView['twilight'];
  readonly document?: ProjectDocument;
  readonly glbMeta?: ModelGlbMetaOptions;
  readonly equipment?: Readonly<Record<string, ModelEquipmentInput>>;
  readonly structure?: StructureObservationPayload;
  readonly vfx?: VfxObservationPayload;
  readonly world?: WorldObservationPayload;
  readonly png?: string;
  readonly wave?: readonly number[];
}
let loaded: Payload = {};
let worldRenderer: WorldObservationRenderer | undefined;
export const load = (payload: Payload): void => {
  if (!payload.world) {
    worldRenderer?.dispose();
    worldRenderer = undefined;
  }
  loaded = payload;
};

const capturePngAsset = async (
  png: string,
  v: ViewOptions,
): Promise<{ mime: string; data: string }> => {
  const img = new Image();
  img.src = 'data:image/png;base64,' + png;
  await img.decode();
  const width = img.width * v.scale;
  const height = img.height * v.scale;
  if (width > 4096 || height > 4096) throw new Error('Scaled image exceeds 4096 pixels');
  const { canvas, context } = createCanvas2d(width, height);
  fillBackground(
    context,
    width,
    height,
    v.background === 'environment' ? 'transparent' : v.background,
  );
  context.imageSmoothingEnabled = false;
  context.drawImage(img, 0, 0, width, height);
  return { mime: 'image/png', data: canvas.toDataURL('image/png').split(',')[1] };
};

const captureWaveAsset = (
  wave: readonly number[],
  v: ViewOptions,
): { mime: string; data: string } => {
  const { canvas, context } = createCanvas2d(v.width, v.height);
  fillBackground(context, v.width, v.height, v.background);
  context.strokeStyle = '#dca35f';
  context.beginPath();
  wave.forEach((amplitude, x) => {
    const px = (x / (wave.length - 1)) * v.width;
    context.moveTo(px, ((1 - amplitude) * v.height) / 2);
    context.lineTo(px, ((1 + amplitude) * v.height) / 2);
  });
  context.stroke();
  return { mime: 'image/png', data: canvas.toDataURL('image/png').split(',')[1] };
};

const captureNonModelAsset = async (v: ViewOptions): Promise<{ mime: string; data: string }> => {
  if (loaded.png) return capturePngAsset(loaded.png, v);
  if (loaded.wave) return captureWaveAsset(loaded.wave, v);
  throw new Error('No renderable asset loaded');
};

const captureBuildReplay = async (
  model: ProjectDocument,
  v: StudioView,
): Promise<{ mime: string; data: string }> => {
  const err = validateModelBuildPreview({ ...v, gif: true });
  if (err) throw new Error(err);
  if (!isModelBuildCamera(v.camera)) {
    throw new Error(
      `Build replay camera supports ${MODEL_BUILD_PREVIEW_CONTRACT.cameras.join('/')}`,
    );
  }
  const result = await renderBuildGif({
    document: model,
    studio: v.studio,
    cameraMode: v.camera,
  });
  return { mime: 'image/gif', data: encodeBase64Bytes(result.bytes) };
};

interface SheetTileSpec {
  readonly label: string;
  readonly camera: ViewOptions['camera'];
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly wireframe?: boolean;
  readonly skeleton?: boolean;
}

const SHEET_TILES: Readonly<Record<'turnaround' | 'inspect', readonly SheetTileSpec[]>> = {
  turnaround: [
    { label: 'FRONT', camera: 'front' },
    { label: '3/4', camera: 'perspective', azimuth: 45, elevation: 20 },
    { label: 'SIDE', camera: 'left' },
    { label: 'BACK', camera: 'back' },
  ],
  inspect: [
    { label: '3/4', camera: 'perspective', azimuth: 45, elevation: 20 },
    { label: 'FRONT', camera: 'front' },
    {
      label: 'WIRE+RIG',
      camera: 'perspective',
      azimuth: 45,
      elevation: 20,
      wireframe: true,
      skeleton: true,
    },
    { label: 'TOP', camera: 'top' },
  ],
};

const drawTileBadge = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  label: string,
): void => {
  ctx.font = 'bold 11px monospace';
  const padX = 6;
  const textWidth = Math.ceil(ctx.measureText(label).width);
  ctx.fillStyle = 'rgba(15, 18, 24, 0.78)';
  ctx.fillRect(x + 6, y + 6, textWidth + padX * 2, 18);
  ctx.fillStyle = '#f0f4f8';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + 6 + padX, y + 15);
};

const renderSheetTile = async (
  model: ProjectDocument,
  v: StudioView,
  clip: ProjectDocument['animations'][string] | undefined,
  surface: ReturnType<typeof createCaptureSurface>,
  tileCanvas: ReturnType<typeof createCanvas2d>,
  spec: SheetTileSpec,
  equipment?: Readonly<Record<string, ModelEquipmentInput>>,
): Promise<void> => {
  const tv: StudioView = {
    ...v,
    width: tileCanvas.canvas.width,
    height: tileCanvas.canvas.height,
    camera: spec.camera,
    azimuth: spec.azimuth,
    elevation: spec.elevation,
    wireframe: spec.wireframe ?? v.wireframe,
    skeleton: spec.skeleton ?? v.skeleton,
    sheet: undefined,
  };
  const modelHandle = await loadModelGlbScene(model, {
    showSkeleton: tv.skeleton,
    showTextures: tv.textures,
    showWireframe: tv.wireframe,
    glbMeta: loaded.glbMeta,
    equipment,
  });
  surface.scene.add(modelHandle.root);
  try {
    const framing = computeTargetFraming(model, modelHandle, surface, tv, false, clip);
    paintModelFrames(modelHandle, surface, tileCanvas.context, tv, clip, framing);
  } finally {
    surface.scene.remove(modelHandle.root);
    modelHandle.dispose();
  }
};

const captureSheet = async (
  model: ProjectDocument,
  v: StudioView,
  clip: ProjectDocument['animations'][string] | undefined,
  equipment?: Readonly<Record<string, ModelEquipmentInput>>,
): Promise<{ mime: string; data: string }> => {
  const tileW = Math.max(16, Math.floor(v.width / 2));
  const tileH = Math.max(16, Math.floor(v.height / 2));
  const sheetCanvas = createCanvas2d(v.width, v.height);
  fillBackground(
    sheetCanvas.context,
    v.width,
    v.height,
    v.background === 'environment' ? 'transparent' : v.background,
  );
  const surface = createCaptureSurface({
    width: tileW,
    height: tileH,
    cameraMode: 'perspective',
    studio: v.studio,
    forward: model.settings.forward,
  });
  const tileCanvas = createCanvas2d(tileW, tileH);
  try {
    const sheetTiles =
      v.sheet === 'turnaround' || v.sheet === 'inspect'
        ? SHEET_TILES[v.sheet]
        : SHEET_TILES.turnaround;
    for (const [idx, spec] of sheetTiles.entries()) {
      await renderSheetTile(model, v, clip, surface, tileCanvas, spec, equipment);
      const dx = (idx % 2) * tileW;
      const dy = Math.floor(idx / 2) * tileH;
      sheetCanvas.context.drawImage(tileCanvas.canvas, dx, dy);
      drawTileBadge(sheetCanvas.context, dx, dy, spec.label);
    }
    sheetCanvas.context.fillStyle = '#16191f';
    sheetCanvas.context.fillRect(tileW - 1, 0, 2, v.height);
    sheetCanvas.context.fillRect(0, tileH - 1, v.width, 2);
    return { mime: 'image/png', data: sheetCanvas.canvas.toDataURL('image/png').split(',')[1] };
  } finally {
    disposeCaptureSurface(surface);
  }
};

const resolveValidatedClip = (
  model: ProjectDocument,
  v: StudioView,
): ProjectDocument['animations'][string] | undefined => {
  const clip = v.clip
    ? Object.values(model.animations).find((c) => c.id === v.clip || c.name === v.clip)
    : undefined;
  if (v.clip && !clip) throw new Error('Unknown clip: ' + v.clip);
  if (v.time > 0 && !clip) throw new Error('A nonzero time requires --clip');
  if (clip && v.time > clip.durationSeconds) throw new Error('Time exceeds clip duration');
  return clip;
};

const captureModelMedia = async (
  model: NonNullable<typeof loaded.document>,
  v: StudioView,
  replay: boolean,
  equipment?: Readonly<Record<string, ModelEquipmentInput>>,
): Promise<{ mime: string; data: string }> => {
  if (v.mode === 'build') {
    if (!replay) {
      const err = validateModelBuildPreview({ ...v, gif: false });
      throw new Error(err ?? 'model preview with mode = "build" requires kind = "gif"');
    }
    return captureBuildReplay(model, v);
  }
  const clip = resolveValidatedClip(model, v);
  if (!replay && v.sheet === 'flipbook')
    return captureModelFlipbook(model, v, clip, equipment, loaded.glbMeta);
  if (!replay && v.sheet !== undefined) return captureSheet(model, v, clip, equipment);
  const durationSeconds = v.duration ?? clip?.durationSeconds ?? 3;
  const frames = replay
    ? requestedReplayFrameCount(durationSeconds, v.fps)
    : STILL_FRAME_PLAN.frames;
  if (frames > 300 || frames * v.width * v.height > 100000000)
    throw new Error('Replay exceeds 300 frames or 100 million pixels');
  const plan = replay ? planReplayFrames(durationSeconds, v.fps) : undefined;
  const modelHandle = await loadModelGlbScene(model, {
    showSkeleton: v.skeleton,
    showTextures: v.textures,
    showWireframe: v.wireframe,
    glbMeta: loaded.glbMeta,
    equipment,
  });
  const surface = createCaptureSurface({
    width: v.width,
    height: v.height,
    cameraMode: 'perspective',
    studio: v.studio,
    forward: model.settings.forward,
  });
  const output = createCanvas2d(v.width, v.height);
  try {
    surface.scene.add(modelHandle.root);
    const framing = computeTargetFraming(model, modelHandle, surface, v, replay, clip);
    if (plan) {
      const recorder = new GifFrameRecorder({ width: v.width, height: v.height });
      paintModelFrames(modelHandle, surface, output.context, v, clip, framing, {
        plan,
        onFrame: (delayMs) => recorder.addFrame(output.context, delayMs),
      });
      return { mime: 'image/gif', data: encodeBase64Bytes(recorder.finish()) };
    }
    paintModelFrames(modelHandle, surface, output.context, v, clip, framing);
    return { mime: 'image/png', data: output.canvas.toDataURL('image/png').split(',')[1] };
  } finally {
    modelHandle.dispose();
    disposeCaptureSurface(surface);
  }
};

const loadedAssetKind = (): DeclaredAssetKind => {
  if (loaded.structure) return 'structure';
  if (loaded.vfx) return 'vfx';
  if (loaded.world) return 'world';
  if (loaded.document) return 'model';
  if (loaded.png) return 'sprite';
  if (loaded.wave) return 'sound';
  throw new Error('No renderable asset loaded');
};

export const capture = async (
  v: ViewOptions,
  replay: boolean,
): Promise<{ mime: string; data: string }> => {
  const failure = validateCapturePreview(loadedAssetKind(), replay, v);
  if (failure) throw new Error(failure.message);
  if (loaded.world) {
    worldRenderer ??= new WorldObservationRenderer(v.width, v.height);
    return worldRenderer.capture(loaded.world, v.width, v.height);
  }
  if (!loaded.document && !loaded.structure && !loaded.vfx) return captureNonModelAsset(v);
  if (!loaded.studio) throw new Error('Missing resolved studio look');
  const view: StudioView = { ...v, studio: loaded.studio, twilight: loaded.twilight };
  if (loaded.structure) {
    return replay
      ? captureStructureGif(loaded.structure, view)
      : captureStructureObservation(loaded.structure, view);
  }
  if (loaded.vfx) return captureVfxMedia(loaded.vfx, view, replay);
  return captureModelMedia(loaded.document!, view, replay, loaded.equipment);
};
