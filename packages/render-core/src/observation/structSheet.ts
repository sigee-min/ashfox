import { encodeBase64Bytes } from '@ashfox/internal-contracts';
import * as THREE from 'three';

import { collectStructureCutBands } from '@ashfox/engine-core';
import { applyEyeLevelCamera, frameBoxAtAngles } from '../cameraPresets';
import {
  createCaptureSurface,
  disposeCaptureSurface,
  resetCaptureView,
  type CaptureSurface,
} from '../captureSurface';
import {
  buildStructureScene,
  type StructureObservationPayload,
  type StructureObservationSlice,
  type StructureSceneBuildOptions,
  type StructureSceneHandle,
} from '../glbStruct';
import { createStudioEnvironment } from '../viewportEnvironment';
import type { StudioView } from './contract';
import { GifFrameRecorder } from '../capture/gifRecorder';
import { planReplayFrames, type ReplayFramePlan } from '../capture/replayTiming';
import { createCanvas2d, fillBackground } from './modelRender';
import {
  createInteriorCameraResolver,
  detectFrontAzimuth,
  frameHeroAngles,
  planInteriorTiles,
  resolveSingleAzimuth,
  tileSpecs,
  type ExteriorTileSpec,
} from './structCamera';

const drawSheetBadge = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  label: string,
): void => {
  ctx.font = 'bold 11px monospace';
  const padX = 6;
  const textWidth = Math.ceil(ctx.measureText(label).width);
  ctx.fillStyle = 'rgba(15, 18, 24, 0.82)';
  ctx.fillRect(x + 6, y + 6, textWidth + padX * 2, 18);
  ctx.fillStyle = '#f0f4f8';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + 6 + padX, y + 15);
};

const drawGridDividers = (
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cols: number,
  rows: number,
  tileW: number,
  tileH: number,
): void => {
  ctx.fillStyle = '#16191f';
  for (let c = 1; c < cols; c += 1) ctx.fillRect(c * tileW - 1, 0, 2, h);
  for (let r = 1; r < rows; r += 1) ctx.fillRect(0, r * tileH - 1, w, 2);
};

const deriveCutSlices = (
  payload: StructureObservationPayload,
): readonly StructureObservationSlice[] =>
  payload.cutSlices && payload.cutSlices.length > 0
    ? payload.cutSlices
    : collectStructureCutBands(payload.floors, payload.size[1]);

type TileRenderOptions = StructureSceneBuildOptions & {
  readonly positionCamera: (
    bounds: THREE.Box3,
    camera: THREE.PerspectiveCamera,
    root: THREE.Group,
  ) => THREE.Vector3;
};

type SceneCacheEntry = {
  readonly opts: StructureSceneBuildOptions;
  readonly handle: StructureSceneHandle;
};

const sameSceneOptions = (a: StructureSceneBuildOptions, b: StructureSceneBuildOptions): boolean =>
  a.glb === b.glb &&
  a.clipY === b.clipY &&
  (a.twilight ?? false) === (b.twilight ?? false) &&
  (a.interiorFill ?? false) === (b.interiorFill ?? false) &&
  a.dioramaBase === b.dioramaBase;

const acquireCachedScene = async (
  cache: SceneCacheEntry[],
  payload: StructureObservationPayload,
  options: TileRenderOptions,
): Promise<StructureSceneHandle> => {
  const hit = cache.find((entry) => sameSceneOptions(entry.opts, options));
  if (hit) return hit.handle;
  const handle = await buildStructureScene(payload, options);
  cache.push({ opts: options, handle });
  return handle;
};

const renderTileToCanvas = async (
  surface: CaptureSurface,
  tileCanvas: ReturnType<typeof createCanvas2d>,
  payload: StructureObservationPayload,
  v: StudioView,
  options: TileRenderOptions,
  sceneCache: SceneCacheEntry[],
): Promise<void> => {
  surface.renderer.localClippingEnabled = options.clipY !== undefined && options.glb === undefined;
  const handle = await acquireCachedScene(sceneCache, payload, options);
  if (options.twilight) {
    if (!v.twilight) throw new Error('Missing twilight look');
    surface.environment.dispose();
    surface.environment = createStudioEnvironment(surface.renderer, surface.scene, surface.camera, {
      ...v.studio,
      look: v.twilight,
    });
  }
  surface.scene.add(handle.root);
  try {
    surface.environment.prepare(handle.root);
    const target = options.positionCamera(handle.bounds, surface.camera, handle.root);
    surface.environment.render(surface.camera, 0, target);
    const bg = v.background === 'environment' ? 'transparent' : v.background;
    fillBackground(tileCanvas.context, tileCanvas.canvas.width, tileCanvas.canvas.height, bg);
    tileCanvas.context.drawImage(surface.renderCanvas, 0, 0);
  } finally {
    surface.scene.remove(handle.root);
  }
};

const renderGridSheet = async (
  cols: number,
  rows: number,
  v: StudioView,
  sheetBg: string,
  renderItem: (
    idx: number,
    surface: CaptureSurface,
    tileCanvas: ReturnType<typeof createCanvas2d>,
  ) => Promise<string | null>,
): Promise<{ mime: string; data: string }> => {
  const tileW = Math.max(16, Math.floor(v.width / cols));
  const tileH = Math.max(16, Math.floor(v.height / rows));
  const sheetCanvas = createCanvas2d(v.width, v.height);
  fillBackground(sheetCanvas.context, v.width, v.height, sheetBg);
  const surface = createCaptureSurface({
    width: tileW,
    height: tileH,
    cameraMode: 'perspective',
    studio: v.studio,
    forward: 'north',
  });
  const tileCanvas = createCanvas2d(tileW, tileH);
  try {
    const total = cols * rows;
    for (let idx = 0; idx < total; idx += 1) {
      if (idx > 0)
        resetCaptureView(surface, { width: tileW, height: tileH }, v.studio.resolvedCamera);
      const label = await renderItem(idx, surface, tileCanvas);
      if (label === null) continue;
      const dx = (idx % cols) * tileW;
      const dy = Math.floor(idx / cols) * tileH;
      sheetCanvas.context.drawImage(tileCanvas.canvas, dx, dy);
      if (label.length > 0) drawSheetBadge(sheetCanvas.context, dx, dy, label);
    }
    drawGridDividers(sheetCanvas.context, v.width, v.height, cols, rows, tileW, tileH);
    return { mime: 'image/png', data: sheetCanvas.canvas.toDataURL('image/png').split(',')[1] };
  } finally {
    disposeCaptureSurface(surface);
  }
};

type SheetTileConfig = TileRenderOptions & { readonly label: string };

const renderConfiguredSheet = async (
  cols: number,
  rows: number,
  tiles: readonly SheetTileConfig[],
  payload: StructureObservationPayload,
  v: StudioView,
  sheetBg?: string,
) => {
  const sceneCache: SceneCacheEntry[] = [];
  try {
    return await renderGridSheet(
      cols,
      rows,
      v,
      sheetBg ?? (v.background === 'environment' ? 'transparent' : v.background),
      async (idx, surface, tileCanvas) => {
        const tile = tiles[idx];
        if (!tile) return null;
        await renderTileToCanvas(surface, tileCanvas, payload, v, tile, sceneCache);
        return tile.label;
      },
    );
  } finally {
    for (const entry of sceneCache) entry.handle.dispose();
  }
};

const angleTiles = (specs: readonly ExteriorTileSpec[], zoom: number): readonly SheetTileConfig[] =>
  specs.map((spec) => ({
    label: spec.label,
    twilight: spec.twilight,
    positionCamera: (bounds, cam) =>
      frameHeroAngles(cam, bounds, spec.azimuth, spec.elevation, zoom),
  }));

const cutawayTiles = (
  slices: readonly StructureObservationSlice[],
  zoom: number,
): readonly SheetTileConfig[] => {
  const base: SheetTileConfig[] = slices.map((s) => ({
    label: s.label,
    glb: s.glb,
    clipY: s.cutY,
    positionCamera: (b, cam) => frameBoxAtAngles(cam, b, 35, 58, zoom * 1.18, cam.fov, 1.04),
  }));
  if (base.length === 3) {
    base.push({
      label: 'ISOMETRIC OVERVIEW',

      dioramaBase: false,
      positionCamera: (b, cam) => frameBoxAtAngles(cam, b, -135, 24, zoom * 1.12, cam.fov, 1.03),
    });
  }
  return base;
};

const interiorTiles = (
  payload: StructureObservationPayload,
  fov: number,
): readonly SheetTileConfig[] => {
  let resolveCamera: ReturnType<typeof createInteriorCameraResolver> | undefined;
  return planInteriorTiles(payload).map((tile) => ({
    label: tile.label,
    interiorFill: true,
    positionCamera: (_b, camera, root) => {
      resolveCamera ??= createInteriorCameraResolver(root, payload);
      const { eye, lookAt } = resolveCamera(tile);
      applyEyeLevelCamera(camera, eye, lookAt, fov);
      return new THREE.Vector3(...lookAt);
    },
  }));
};

const buildSheetPlan = (
  payload: StructureObservationPayload,
  v: StudioView,
): { cols: number; rows: number; tiles: readonly SheetTileConfig[]; sheetBg?: string } => {
  const frontAz = detectFrontAzimuth(payload);
  if (v.sheet === 'exterior') {
    return { cols: 2, rows: 3, tiles: angleTiles(tileSpecs(frontAz, 'exterior'), v.zoom) };
  }
  if (v.sheet === 'cutaway') {
    const slices = deriveCutSlices(payload);
    const tiles = cutawayTiles(slices, v.zoom);
    const sheetBg = v.background === 'environment' ? '#131924' : v.background;
    return { cols: 2, rows: Math.max(1, Math.ceil(tiles.length / 2)), tiles, sheetBg };
  }
  if (v.sheet === 'interior') {
    const tiles = interiorTiles(payload, v.resolvedCamera?.fov ?? 65);
    const cols = tiles.length === 1 ? 1 : 2;
    return {
      cols,
      rows: Math.max(1, Math.ceil(tiles.length / cols)),
      tiles,
    };
  }
  if (v.sheet === 'turnaround') {
    return {
      cols: 2,
      rows: 2,
      tiles: angleTiles(tileSpecs(frontAz, 'turnaround'), v.zoom),
    };
  }
  const az = resolveSingleAzimuth(payload, v);
  const el = v.elevation ?? (v.camera === 'top' ? 88 : v.camera === 'bottom' ? -88 : 22);
  const single: SheetTileConfig = {
    label: '',
    clipY: v.cutaway,
    ...(el < 0 ? { dioramaBase: false } : {}),
    positionCamera: (b, cam) => frameHeroAngles(cam, b, az, el, v.zoom),
  };
  return { cols: 1, rows: 1, tiles: [single] };
};

/** Captures single-view or 3-mode architectural sheets for structures. */
export const captureStructureObservation = async (
  payload: StructureObservationPayload,
  v: StudioView,
): Promise<{ mime: string; data: string }> => {
  const plan = buildSheetPlan(payload, v);
  return renderConfiguredSheet(plan.cols, plan.rows, plan.tiles, payload, v, plan.sheetBg);
};

const attachBuildClipPlane = (root: THREE.Group, plane: THREE.Plane): void => {
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) if (mat) mat.clippingPlanes = [plane];
  });
};

const prepareBuildClip = (
  surface: CaptureSurface,
  root: THREE.Group,
  v: StudioView,
): THREE.Plane | null => {
  if (v.mode !== 'build' || v.cutaway !== undefined) {
    surface.renderer.localClippingEnabled = v.cutaway !== undefined;
    return null;
  }
  const plane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1);
  surface.renderer.localClippingEnabled = true;
  attachBuildClipPlane(root, plane);
  return plane;
};

const renderStructureGifFrames = (
  payload: StructureObservationPayload,
  surface: CaptureSurface,
  output: ReturnType<typeof createCanvas2d>,
  handle: StructureSceneHandle,
  v: StudioView,
  plan: ReplayFramePlan,
  clipPlane: THREE.Plane | null,
): Uint8Array => {
  const { frames } = plan;
  const baseAz = resolveSingleAzimuth(payload, v);
  const el = v.elevation ?? (v.camera === 'top' ? 88 : v.camera === 'bottom' ? -88 : 22);
  const bg = v.background === 'environment' ? 'transparent' : v.background;
  const recorder = new GifFrameRecorder({ width: v.width, height: v.height });
  for (let i = 0; i < frames; i += 1) {
    if (clipPlane) clipPlane.constant = 1 + (payload.size[1] * (i + 1)) / frames;
    const target = frameHeroAngles(
      surface.camera,
      handle.bounds,
      baseAz + (360 * i) / frames,
      el,
      v.zoom,
    );
    surface.environment.render(surface.camera, 0, target);
    fillBackground(output.context, v.width, v.height, bg);
    output.context.drawImage(surface.renderCanvas, 0, 0);
    recorder.addFrame(output.context, plan.delaysMs[i]!);
  }
  return recorder.finish();
};

/** Renders structure turntable or build-reveal GIF directly from bakedMesh. */
export const captureStructureGif = async (
  payload: StructureObservationPayload,
  v: StudioView,
): Promise<{ mime: string; data: string }> => {
  const plan = planReplayFrames(v.duration ?? 3, v.fps);
  if (plan.frames > 300 || plan.frames * v.width * v.height > 100000000)
    throw new Error('Replay exceeds 300 frames or 100 million pixels');
  const handle = await buildStructureScene(payload, { clipY: v.cutaway });
  const surface = createCaptureSurface({
    width: v.width,
    height: v.height,
    cameraMode: 'perspective',
    studio: v.studio,
    forward: 'north',
  });
  const output = createCanvas2d(v.width, v.height);
  try {
    surface.scene.add(handle.root);
    surface.environment.prepare(handle.root);
    const clipPlane = prepareBuildClip(surface, handle.root, v);
    const bytes = renderStructureGifFrames(payload, surface, output, handle, v, plan, clipPlane);
    return { mime: 'image/gif', data: encodeBase64Bytes(bytes) };
  } finally {
    surface.scene.remove(handle.root);
    handle.dispose();
    disposeCaptureSurface(surface);
  }
};
