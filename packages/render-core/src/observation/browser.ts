import { encodeBase64Bytes } from '@ashfox/internal-contracts';
import {
  MODEL_BUILD_PREVIEW_CONTRACT,
  isModelBuildCamera,
  validateCapturePreview,
  validateModelBuildPreview,
  type DeclaredAssetKind,
  type ProjectDocument,
} from '@ashfox/engine-core';
import {
  type CaptureDimensions,
  createCanvas2d,
  createCaptureSurface,
  disposeCaptureSurface,
  resetCaptureView,
} from '../captureSurface';
import { GifFrameRecorder } from '../capture/gifRecorder';
import { renderBuildGif } from '../capture/renderBuildGif';
import {
  planReplayFrames,
  requestedReplayFrameCount,
  STILL_FRAME_PLAN,
} from '../capture/replayTiming';
import {
  compileModelGlbScene,
  type GlbModelHandle,
  type ModelEquipmentInput,
  type ModelGlbMetaOptions,
} from '../glbModel';
import type { StructureObservationPayload } from '../glbStruct';
import type { VfxObservationPayload } from '../glbVfx';
import { observation } from '../../../library/sdk/three/observation';
import { WorldObservationRenderer } from '../worldRender';
import type { StudioView, ViewOptions, WorldObservationPayload } from './contract';
import {
  computeTargetFraming,
  drawSheetDividers,
  drawTileLabel,
  fillBackground,
  paintModelFrames,
} from './modelRender';
import { FrameBatches } from './frameBatches';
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

let loaded: Payload = {};
let worldRenderer: WorldObservationRenderer | undefined;
let idleModel: ModelSession | undefined;

export const load = (payload: Payload): void => {
  pending?.dispose();
  pending = undefined;
  if (!payload.world) {
    worldRenderer?.dispose();
    worldRenderer = undefined;
  }
  idleModel?.dispose();
  idleModel = undefined;
  loaded = payload;
};

const createModelSession = async (
  model: ProjectDocument,
  v: StudioView,
  size: CaptureDimensions,
  payload: Payload,
) => {
  const loadGlb = await compileModelGlbScene(model, { glbMeta: payload.glbMeta });
  const surface = createCaptureSurface({
    ...size,
    cameraMode: 'perspective',
    studio: v.studio,
    forward: model.settings.forward,
  });
  const models = new Map<string, GlbModelHandle>();
  return {
    surface,
    async acquire(view: StudioView) {
      const key = JSON.stringify([view.skeleton, view.textures, view.wireframe]);
      const hit = models.get(key);
      if (hit) return hit;
      const handle = await loadGlb({
        showSkeleton: view.skeleton,
        showTextures: view.textures,
        showWireframe: view.wireframe,
        equipment: payload.equipment,
      });
      models.set(key, handle);
      return handle;
    },
    dispose() {
      for (const handle of models.values()) handle.dispose();
      disposeCaptureSurface(surface);
    },
  };
};

type ModelSession = Awaited<ReturnType<typeof createModelSession>>;

// One idle session belongs to the current payload. Concurrent captures borrow
// independent surfaces and a stale or failed capture never returns to the cache.
const withModelSession = async (
  model: ProjectDocument,
  v: StudioView,
  size: CaptureDimensions,
  render: (session: ModelSession) => Promise<{ mime: string; data: string }>,
) => {
  const payload = loaded;
  const cached = idleModel;
  idleModel = undefined;
  const session = cached ?? (await createModelSession(model, v, size, payload));
  try {
    if (cached) resetCaptureView(session.surface, size, v.resolvedCamera);
    const result = await render(session);
    if (payload === loaded && !idleModel) idleModel = session;
    return result;
  } finally {
    if (idleModel !== session) session.dispose();
  }
};

const captureSheet = async (
  model: ProjectDocument,
  v: StudioView,
  clip: ProjectDocument['animations'][string] | undefined,
  models: ModelSession,
): Promise<{ mime: string; data: string }> => {
  const { surface } = models;
  const { width: tileW, height: tileH } = surface;
  const sheetCanvas = createCanvas2d(v.width, v.height);
  fillBackground(
    sheetCanvas.context,
    v.width,
    v.height,
    v.background === 'environment' ? 'transparent' : v.background,
  );
  const tileCanvas = createCanvas2d(tileW, tileH);
  const tiles = v.sheet === 'inspect' ? SHEET_TILES.inspect : SHEET_TILES.turnaround;
  for (const [idx, spec] of tiles.entries()) {
    if (idx > 0)
      resetCaptureView(surface, { width: tileW, height: tileH }, v.studio.resolvedCamera);
    const tv: StudioView = {
      ...v,
      width: tileW,
      height: tileH,
      camera: spec.camera,
      azimuth: spec.azimuth,
      elevation: spec.elevation,
      wireframe: spec.wireframe ?? v.wireframe,
      skeleton: spec.skeleton ?? v.skeleton,
      sheet: undefined,
    };
    const modelHandle = await models.acquire(tv);
    surface.scene.add(modelHandle.root);
    try {
      const framing = computeTargetFraming(model, modelHandle, surface, tv, false, clip);
      paintModelFrames(modelHandle, surface, tileCanvas.context, tv, clip, framing);
    } finally {
      surface.scene.remove(modelHandle.root);
    }
    const dx = (idx % 2) * tileW;
    const dy = Math.floor(idx / 2) * tileH;
    sheetCanvas.context.drawImage(tileCanvas.canvas, dx, dy);
    drawTileLabel(sheetCanvas.context, spec.label, dx, dy);
  }
  drawSheetDividers(sheetCanvas.context, v.width, v.height, 2, 2, tileW, tileH);
  return { mime: 'image/png', data: sheetCanvas.canvas.toDataURL('image/png').split(',')[1] };
};

const captureModelMedia = async (
  model: ProjectDocument,
  v: StudioView,
  replay: boolean,
): Promise<{ mime: string; data: string }> => {
  if (v.mode === 'build') {
    const err = validateModelBuildPreview({ ...v, gif: replay });
    if (err) throw new Error(err);
    if (!replay) throw new Error('model preview with mode = "build" requires kind = "gif"');
    if (!isModelBuildCamera(v.camera))
      throw new Error(
        `Build replay camera supports ${MODEL_BUILD_PREVIEW_CONTRACT.cameras.join('/')}`,
      );
    const result = await renderBuildGif({
      document: model,
      studio: v.studio,
      cameraMode: v.camera,
    });
    return { mime: 'image/gif', data: encodeBase64Bytes(result.bytes) };
  }
  const clip = v.clip
    ? Object.values(model.animations).find((c) => c.id === v.clip || c.actions?.includes(v.clip!))
    : undefined;
  if (v.clip && !clip) throw new Error('Unknown clip: ' + v.clip);
  if (v.time > 0 && !clip) throw new Error('A nonzero time requires --clip');
  if (clip && v.time > clip.durationSeconds) throw new Error('Time exceeds clip duration');
  if (!replay && v.sheet !== undefined) {
    const count = v.sheet === 'flipbook' ? 4 : 2;
    const size = {
      width: Math.max(16, Math.floor(v.width / count)),
      height: Math.max(16, Math.floor(v.height / count)),
    };
    return withModelSession(model, v, size, async (session) =>
      v.sheet === 'flipbook'
        ? captureModelFlipbook(model, v, clip, await session.acquire(v), session.surface)
        : captureSheet(model, v, clip, session),
    );
  }
  const durationSeconds = v.duration ?? clip?.durationSeconds ?? 3;
  const frames = replay
    ? requestedReplayFrameCount(durationSeconds, v.fps)
    : STILL_FRAME_PLAN.frames;
  if (frames > 300 || frames * v.width * v.height > 100000000)
    throw new Error('Replay exceeds 300 frames or 100 million pixels');
  const plan = replay ? planReplayFrames(durationSeconds, v.fps) : undefined;
  return withModelSession(model, v, { width: v.width, height: v.height }, async (session) => {
    const modelHandle = await session.acquire(v);
    const { surface } = session;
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
      surface.scene.remove(modelHandle.root);
    }
  });
};

let pending: FrameBatches | undefined;
export const waitBatch = async (index: number) => {
  const frame = pending;
  if (!frame) throw new Error('No pending capture');
  try {
    return await frame.wait(index);
  } catch (error) {
    pending = undefined;
    throw error;
  }
};
export const readFrame = () => {
  const frame = pending;
  if (!frame) throw new Error('No pending capture');
  pending = undefined;
  return frame.read();
};

const stageFrame = async (submission: Promise<FrameBatches>) => {
  pending = await submission;
  return pending.count;
};

const captureKind = (): DeclaredAssetKind => {
  if (pending) throw new Error('Capture already in progress');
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
): Promise<{ mime: string; data: string } | number> => {
  const failure = validateCapturePreview(captureKind(), replay, v);
  if (failure) throw new Error(failure.message);
  if (loaded.world) {
    worldRenderer ??= new WorldObservationRenderer(observation, v.width, v.height);
    return stageFrame(worldRenderer.submit(loaded.world, v.width, v.height));
  }
  if (loaded.png) {
    const img = new Image();
    img.src = 'data:image/png;base64,' + loaded.png;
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
  }
  if (loaded.wave) {
    const wave = loaded.wave;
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
  }
  if (!loaded.studio) throw new Error('Missing resolved studio look');
  const view: StudioView = {
    ...v,
    studio: { ...loaded.studio, resolvedCamera: v.resolvedCamera },
    twilight: loaded.twilight,
  };
  if (loaded.structure)
    return replay
      ? captureStructureGif(loaded.structure, view)
      : stageFrame(captureStructureObservation(loaded.structure, view));
  if (loaded.vfx) return captureVfxMedia(loaded.vfx, view, replay);
  return captureModelMedia(loaded.document!, view, replay);
};
export { sampleModelSprites } from '../capture/modelSprites';
