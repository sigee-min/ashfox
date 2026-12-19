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
import type { Media, Prepared } from './contract';
import { captureStudio, presetLook } from './studioLook';
import { traceRender } from './trace';
import { resolveValidatedPreviewView } from './viewValidation';
import { startWorldAssetServer } from './worldServer';
import { resolveWorldViewCamera, worldIntent } from './worldView';

export const MEDIA_LIMIT_BYTES = 32 * 1024 * 1024;
const WAV_PCM_HEADER_BYTES = 44;
const CAPTURE_REPLY_KEYS = new Set(['mime', 'data']);

/** Peak-per-bin waveform of a 16-bit PCM sound; the one waveform authority for capture and dev. */
export const soundWaveBins = (
  sound: { readonly wav: Uint8Array; readonly frames: number; readonly channels: number },
  bins: number,
): number[] => {
  const view = new DataView(sound.wav.buffer, sound.wav.byteOffset, sound.wav.byteLength);
  return Array.from({ length: bins }, (_, x) => {
    const start = Math.floor((x * sound.frames) / bins);
    const end = Math.floor(((x + 1) * sound.frames) / bins);
    let peak = 0;
    for (let i = start; i < end; i++) {
      for (let ch = 0; ch < sound.channels; ch++) {
        const sample = view.getInt16(WAV_PCM_HEADER_BYTES + (i * sound.channels + ch) * 2, true);
        peak = Math.max(peak, Math.abs(sample / 32768));
      }
    }
    return peak;
  });
};

const cutStructureGlb = (structure: StructureProduct, cutawayY?: number): Uint8Array =>
  buildStructureGlbBytes(
    cutawayY === undefined
      ? structure
      : {
          ...structure,
          bakedMesh: buildStructureBakedMesh(
            structure,
            structure.grid,
            structure.lighting,
            structure.customModels,
            { cutawayY, blockSettings: structure.blockSettings },
          ),
        },
    { includeLods: false },
  );

export const projectStructurePayload = (
  structure: StructureProduct,
  glb: Uint8Array,
  bakedCutawayY?: number,
) => ({
  id: structure.id,
  size: structure.grid.size,
  surfaces: structure.surfaces,
  isTree: structure.grid.auditProfile === 'tree',
  glb,
  ...(bakedCutawayY !== undefined ? { bakedCutawayY } : {}),
  playableMeta: structure.playableMeta,
  floors: structure.grid.floors,
  rooms: structure.grid.rooms,
});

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

const mediaPayload = (asset: Prepared, v: ViewOptions): unknown => {
  if (asset.document) {
    if (v.texture) {
      const texture =
        asset.document.textures[v.texture] ??
        Object.values(asset.document.textures).find((t) => t.name === v.texture);
      if (!texture) throw new BuildFailure('observe.texture', 'Unknown texture', 2);
      return {
        png: Buffer.from(encodeCanonicalPng(rasterizeTexture(asset.document, texture))).toString(
          'base64',
        ),
      };
    }
    if (asset.product?.kind === 'structure') {
      const structure = asset.product.structure;
      return {
        structure: {
          ...projectStructurePayload(structure, cutStructureGlb(structure, v.cutaway), v.cutaway),
          ...(v.sheet === 'cutaway'
            ? {
                cutSlices: collectStructureCutBands(
                  structure.grid.floors,
                  structure.grid.size[1],
                ).map((entry) => ({
                  ...entry,
                  glb: cutStructureGlb(structure, entry.cutY),
                  bakedCutawayY: entry.cutY,
                })),
              }
            : {}),
        },
        studio: captureStudio(v, asset.product.look),
        ...(v.sheet === 'exterior' ? { twilight: presetLook('golden_hour') } : {}),
      };
    }
    const glbMeta = extractModelGlbMeta(asset);
    if (!glbMeta)
      throw new BuildFailure('observe.kind', 'Model observation requires a compiled model', 2);
    return {
      studio: captureStudio(v, glbMeta.look),
      document: asset.document,
      glbMeta,
      ...(asset.equipment ? { equipment: asset.equipment } : {}),
    };
  }
  if (asset.kind === 'sprite') {
    if (asset.sprite?.kind !== 'stage' || asset.sprite.stage !== v.stage)
      throw new BuildFailure('observe.stage', 'Requested sprite stage was not prepared', 2);
    return { png: Buffer.from(asset.sprite.png).toString('base64') };
  }
  if (asset.product?.kind === 'sound') {
    const sound = v.variant
      ? asset.product.sounds.find((s) => s.variant === v.variant)
      : asset.product.sounds[0];
    if (!sound) throw new BuildFailure('observe.variant', 'Unknown variant: ' + v.variant, 2);
    return { wave: soundWaveBins(sound, v.width) };
  }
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
    return { mime: 'image/png', bytes: encodeRgbaBufferPng(sheet.rgba, sheet.width, sheet.height) };
  }
  if (asset.worldView) {
    if (v.camera === 'top')
      return { mime: 'image/png', bytes: renderWorldTopMedia(asset.worldView.world, v) };
    const { world, bundles, sourcePath, workspace, settings } = asset.worldView;
    const bundle = bundles.get(viewName);
    if (!bundle) throw new BuildFailure('observe.world', 'World view bundle was not prepared', 3);
    const view = resolveWorldViewCamera(world, v);
    const structures = selectVisibleSettlementStructures(world, view);
    const server = await renderer.worldAssets(bundle, structures, () =>
      startWorldAssetServer(
        world,
        bundle,
        { sourcePath, files: asset.files, workspace, ...(settings ? { settings } : {}) },
        structures,
      ),
    );
    return captureChromeMedia(
      renderer,
      {
        world: {
          manifestUrl: server.manifestUrl,
          structures: server.structures,
          camPos: view.camPos,
          lookAt: view.lookAt,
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
  }
  return captureChromeMedia(renderer, mediaPayload(asset, v), v, gif, signal);
};
