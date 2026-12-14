import { renderSoundInspectSheet } from '@ashfox/audio-core';
import { BuildFailure } from '@ashfox/asset-build';
import {
  encodeTransportJson,
  hasExactContractKeys,
  isClosedContractRecord,
} from '@ashfox/internal-contracts';
import {
  buildStructureBakedMesh,
  buildStructureGlbBytes,
  collectStructureCutBands,
  encodeCanonicalPng,
  encodeRgbaBufferPng,
  rasterizeTexture,
  renderWorldTopMapPng,
  selectVisibleSettlementStructures,
  spriteInspectSheetPng,
  type CanonicalTextureRaster,
  type StructureProduct,
} from '@ashfox/engine-core';
import {
  resolveWorldObservationLook,
  type RenderControls,
  type ViewOptions,
  type WorldObservationPayload,
} from '@ashfox/render-core/observation/contract';
import { assertObservationActive } from './cancellation';
import type { ChromeRenderer } from './chrome';
import type { Media, Prepared, WorldViewPrepared } from './contract';
import { captureStudio, presetLook } from './studioLook';
import { traceRender } from './trace';
import { resolveValidatedPreviewView } from './viewValidation';
import { startWorldAssetServer } from './worldServer';
import { resolveWorldViewCamera, worldIntent } from './worldView';

export const MEDIA_LIMIT_BYTES = 32 * 1024 * 1024;

const resolveTexture = (document: NonNullable<Prepared['document']>, selector: string) => {
  const texture =
    document.textures[selector] ??
    Object.values(document.textures).find((t) => t.name === selector);
  if (!texture) throw new BuildFailure('observe.texture', 'Unknown texture', 2);
  return Buffer.from(encodeCanonicalPng(rasterizeTexture(document, texture))).toString('base64');
};

const WAV_PCM_HEADER_BYTES = 44;

const binPeak = (view: DataView, channels: number, start: number, end: number): number => {
  let peak = 0;
  for (let i = start; i < end; i++) {
    for (let ch = 0; ch < channels; ch++) {
      const sample = view.getInt16(WAV_PCM_HEADER_BYTES + (i * channels + ch) * 2, true);
      peak = Math.max(peak, Math.abs(sample / 32768));
    }
  }
  return peak;
};

const selectSound = (asset: Prepared, variant?: string) => {
  if (asset.product?.kind !== 'sound')
    throw new BuildFailure('observe.kind', 'Expected a sound', 2);
  const sound = variant
    ? asset.product.sounds.find((s) => s.variant === variant)
    : asset.product.sounds[0];
  if (!sound) throw new BuildFailure('observe.variant', 'Unknown variant: ' + variant, 2);
  return sound;
};

/** Peak-per-bin waveform of a 16-bit PCM sound; the one waveform authority for capture and dev. */
export const soundWaveBins = (
  sound: {
    readonly wav: Uint8Array;
    readonly frames: number;
    readonly channels: number;
  },
  bins: number,
): number[] => {
  const view = new DataView(sound.wav.buffer, sound.wav.byteOffset, sound.wav.byteLength);
  return Array.from({ length: bins }, (_, x) => {
    const start = Math.floor((x * sound.frames) / bins);
    const end = Math.floor(((x + 1) * sound.frames) / bins);
    return binPeak(view, sound.channels, start, end);
  });
};

const soundWavePayload = (asset: Prepared, v: ViewOptions): { readonly wave: number[] } => ({
  wave: soundWaveBins(selectSound(asset, v.variant), v.width),
});

const buildStructureCutSlices = (
  structure: Extract<NonNullable<Prepared['product']>, { kind: 'structure' }>['structure'],
) =>
  collectStructureCutBands(structure.grid.floors, structure.grid.size[1]).map((entry) => ({
    ...entry,
    glb: buildStructureGlbBytes(
      {
        ...structure,
        bakedMesh: buildStructureBakedMesh(
          structure,
          structure.grid,
          structure.lighting,
          structure.customModels,
          { cutawayY: entry.cutY },
        ),
      },
      { includeLods: false },
    ),
  }));

export const projectStructurePayload = (structure: StructureProduct, glb: Uint8Array) => ({
  id: structure.id,
  size: structure.grid.size,
  surfaces: structure.surfaces,
  isTree: structure.grid.auditProfile === 'tree',
  glb,
  playableMeta: structure.playableMeta,
  floors: structure.grid.floors,
  rooms: structure.grid.rooms,
});

const structurePayload = (
  structure: Extract<NonNullable<Prepared['product']>, { kind: 'structure' }>['structure'],
  v: ViewOptions,
) => {
  const cutStructure =
    v.cutaway !== undefined
      ? {
          ...structure,
          bakedMesh: buildStructureBakedMesh(
            structure,
            structure.grid,
            structure.lighting,
            structure.customModels,
            { cutawayY: v.cutaway },
          ),
        }
      : structure;
  return {
    structure: {
      ...projectStructurePayload(
        structure,
        buildStructureGlbBytes(cutStructure, { includeLods: false }),
      ),
      ...(v.sheet === 'cutaway' ? { cutSlices: buildStructureCutSlices(structure) } : {}),
    },
  };
};

/** Extracts compiled GLB hook/rig-socket metadata for model observation and dev viewer reloads. */
export const extractModelGlbMeta = (asset: Prepared) =>
  asset.product?.kind === 'model'
    ? {
        look: asset.product.look,
        hooks: asset.product.hooks,
        rigContract: asset.product.telemetry?.rigContract,
        rigSockets: asset.product.telemetry?.rigSockets,
      }
    : undefined;

/** Projects the already-emitted VFX GLB and playback metadata for capture and dev. */
export const projectVfxPayload = (
  product: Extract<NonNullable<Prepared['product']>, { kind: 'vfx' }>,
) =>
  ({
    look: presetLook('moonlit_lantern'),
    glb: product.glb,
    durationSeconds: product.vfx.durationSeconds,
    loop: product.vfx.loop,
    flipbookManifest: product.vfx.flipbookManifest,
  }) as const;

const modelMediaPayload = (asset: Prepared, v: ViewOptions) => {
  const glbMeta = extractModelGlbMeta(asset);
  if (!glbMeta)
    throw new BuildFailure('observe.kind', 'Model observation requires a compiled model', 2);
  return {
    studio: captureStudio(v, glbMeta.look),
    document: asset.document,
    glbMeta,
    ...(asset.equipment ? { equipment: asset.equipment } : {}),
  };
};

const mediaPayload = (asset: Prepared, v: ViewOptions): unknown => {
  if (asset.document) {
    if (v.texture) return { png: resolveTexture(asset.document, v.texture) };
    if (asset.product?.kind === 'structure') {
      return {
        ...structurePayload(asset.product.structure, v),
        studio: captureStudio(v, asset.product.look),
        ...(v.sheet === 'exterior' ? { twilight: presetLook('golden_hour') } : {}),
      };
    }
    return modelMediaPayload(asset, v);
  }
  if (asset.kind === 'sprite') {
    if (asset.sprite?.kind !== 'stage' || asset.sprite.stage !== v.stage)
      throw new BuildFailure('observe.stage', 'Requested sprite stage was not prepared', 2);
    return { png: Buffer.from(asset.sprite.png).toString('base64') };
  }
  if (asset.product?.kind === 'sound') return soundWavePayload(asset, v);
  if (asset.product?.kind === 'vfx') {
    const vfx = projectVfxPayload(asset.product);
    return { vfx, studio: captureStudio(v, vfx.look) };
  }
  throw new BuildFailure('observe.kind', 'Unsupported asset', 2);
};

/** Synchronous 2D top-down world diagnostic map capture. */
export const renderWorldTopMedia = (
  world: Parameters<typeof renderWorldTopMapPng>[0],
  v: ViewOptions,
): Uint8Array =>
  renderWorldTopMapPng(
    world,
    v.width,
    v.height,
    v.background === 'transparent',
    v.resolvedCamera?.exposure.targetEv,
  );

const assertMediaBudget = (bytes: number): void => {
  if (bytes > MEDIA_LIMIT_BYTES)
    throw new BuildFailure(
      'observe.budget',
      `Media exceeds ${MEDIA_LIMIT_BYTES / (1024 * 1024)} MiB`,
      3,
    );
};

const CAPTURE_REPLY_KEYS = new Set(['mime', 'data']);

const decodeChromeMedia = (reply: unknown): Media => {
  if (
    !isClosedContractRecord(reply) ||
    !hasExactContractKeys(reply, CAPTURE_REPLY_KEYS) ||
    typeof reply.mime !== 'string' ||
    typeof reply.data !== 'string'
  )
    throw new BuildFailure('capture.render', 'Malformed renderer media reply', 3);

  // The renderer emits padded base64. Count its decoded bytes without allocating the buffer.
  assertMediaBudget(Buffer.byteLength(reply.data, 'base64'));
  const bytes = Buffer.from(reply.data, 'base64');
  assertMediaBudget(bytes.length);
  return { mime: reply.mime, bytes };
};

const captureChromeMedia = async (
  renderer: ChromeRenderer,
  loadPayload: unknown,
  v: ViewOptions,
  gif: boolean,
  signal: AbortSignal,
): Promise<Media> => {
  assertObservationActive(signal);
  await renderer.start();
  assertObservationActive(signal);
  await renderer.evaluate(
    'AshfoxObserver.load(JSON.parse(' + JSON.stringify(encodeTransportJson(loadPayload)) + '))',
  );
  assertObservationActive(signal);
  void traceRender('payload loaded');
  const reply = await renderer.evaluate(
    'AshfoxObserver.capture(' + JSON.stringify(v) + ',' + gif + ')',
  );
  assertObservationActive(signal);
  return decodeChromeMedia(reply);
};

const renderWorldWebglMedia = async (
  { world, bundles, sourcePath, workspace }: WorldViewPrepared,
  viewName: string,
  sourceFiles: Prepared['files'],
  v: ViewOptions,
  renderer: ChromeRenderer,
  signal: AbortSignal,
): Promise<Media> => {
  const bundle = bundles.get(viewName);
  if (!bundle) {
    throw new BuildFailure('observe.world', 'World view bundle was not prepared', 3);
  }
  const view = resolveWorldViewCamera(world, v);
  const { camPos, lookAt } = view;
  const structures = selectVisibleSettlementStructures(world, view);
  const server = await renderer.worldAssets(bundle, structures, () =>
    startWorldAssetServer(world, bundle, { sourcePath, files: sourceFiles, workspace }, structures),
  );
  return captureChromeMedia(
    renderer,
    {
      world: {
        manifestUrl: server.manifestUrl,
        structures: server.structures,
        camPos,
        lookAt,
        ...worldIntent(v),
        ...(v.stage !== 'final' ? { stage: v.stage } : {}),
        look: resolveWorldObservationLook(v),
        transparent: v.background === 'transparent',
      } satisfies WorldObservationPayload,
    },
    v,
    false,
    signal,
  );
};

const renderWorldObserveMedia = (
  product: WorldViewPrepared,
  viewName: string,
  sourceFiles: Prepared['files'],
  v: ViewOptions,
  renderer: ChromeRenderer,
  signal: AbortSignal,
): Promise<Media> | Media =>
  v.camera === 'top'
    ? { mime: 'image/png', bytes: renderWorldTopMedia(product.world, v) }
    : renderWorldWebglMedia(product, viewName, sourceFiles, v, renderer, signal);

export const renderMedia = async (
  asset: Prepared,
  viewName: string,
  renderer: ChromeRenderer,
  signal: AbortSignal,
  controls?: RenderControls,
): Promise<Media> => {
  const { view: v, gif } =
    (!controls && !asset.equipment ? asset.worldView?.selections.get(viewName) : undefined) ??
    resolveValidatedPreviewView(
      asset.kind,
      asset.declarations,
      viewName,
      Boolean(asset.equipment),
      controls,
    );
  assertObservationActive(signal);
  if (v.sheet === 'inspect' && asset.kind === 'sprite') {
    const s = asset.sprite;
    if (s?.kind !== 'inspect-sheet')
      throw new BuildFailure('observe.audit', 'Sprite inspect sheet was not prepared', 2);
    const raster: CanonicalTextureRaster = {
      width: s.width,
      height: s.height,
      rgba: {
        length: s.rgba.length,
        at: (i: number) => s.rgba[i],
        copy: () => new Uint8Array(s.rgba),
        [Symbol.iterator]: () => s.rgba[Symbol.iterator](),
      },
    };
    return {
      mime: 'image/png',
      bytes: spriteInspectSheetPng({ profile: s.profile, raster }, s.audit),
    };
  }
  if (v.sheet === 'inspect' && asset.product?.kind === 'sound') {
    const sheet = renderSoundInspectSheet(asset.product.sounds);
    return {
      mime: 'image/png',
      bytes: encodeRgbaBufferPng(sheet.rgba, sheet.width, sheet.height),
    };
  }
  if (asset.worldView)
    return renderWorldObserveMedia(asset.worldView, viewName, asset.files, v, renderer, signal);
  return captureChromeMedia(renderer, mediaPayload(asset, v), v, gif, signal);
};
