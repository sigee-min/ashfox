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
  emitVfxGlb,
  encodeCanonicalPng,
  encodeRgbaBufferPng,
  formatDidYouMean,
  rasterizeTexture,
  renderWorldTopMapPng,
  selectVisibleSettlementStructures,
  spriteInspectSheetPng,
  validateModelBuildPreview,
  type CanonicalTextureRaster,
  type WorldGltfBundle,
  type WorldProduct,
} from '@ashfox/engine-core';
import { WORLD_TIME_STAGES } from '@ashfox/engine-core/exports/worldSdk';
import { DEFAULT_VIEW, type ViewOptions } from '@ashfox/render-core/observation/contract';
import { ChromeRenderer } from './chrome';
import type { Media, Prepared } from './contract';
import { assertWorldWeatherOptions } from './weather';
import { startWorldAssetServer } from './worldServer';
import { buildPreviewView, resolveWorldViewCamera, WORLD_DIRECTIONAL_AZIMUTH } from './worldView';
import { traceRender } from './trace';

const MEDIA_LIMIT_MIB = 32;

export const renderCapabilities = {
  format: 'ashfox-render',
  version: 1,
  inputs: ['ashfox-file', 'memory-source-graph'],
  media: ['image/png', 'image/gif'],
  viewDefaults: DEFAULT_VIEW,
  limits: {
    inputBytes: 16 * 1024 * 1024,
    compileSeconds: 120,
    renderSeconds: 120,
    mediaBytes: MEDIA_LIMIT_MIB * 1024 * 1024,
  },
};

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
          structure.grid,
          structure.lighting,
          structure.customModels,
          { cutawayY: entry.cutY },
        ),
      },
      { includeLods: false },
    ),
  }));

const structurePayload = (
  structure: Extract<NonNullable<Prepared['product']>, { kind: 'structure' }>['structure'],
  v: ViewOptions,
) => {
  const cutStructure =
    v.cutaway !== undefined
      ? {
          ...structure,
          bakedMesh: buildStructureBakedMesh(
            structure.grid,
            structure.lighting,
            structure.customModels,
            { cutawayY: v.cutaway },
          ),
        }
      : structure;
  return {
    structure: {
      id: structure.id,
      size: structure.grid.size,
      glb: buildStructureGlbBytes(cutStructure, { includeLods: false }),
      playableMeta: structure.playableMeta,
      floors: structure.grid.floors,
      rooms: structure.grid.rooms,
      ...(v.sheet === 'cutaway' ? { cutSlices: buildStructureCutSlices(structure) } : {}),
    },
  };
};

/** Extracts compiled GLB hook/rig-socket metadata for model observation and dev viewer reloads. */
export const extractModelGlbMeta = (asset: Prepared) =>
  asset.product?.kind === 'model'
    ? {
        hooks: asset.product.hooks,
        rigContract: asset.product.telemetry?.rigContract,
        rigSockets: asset.product.telemetry?.rigSockets,
      }
    : undefined;

const modelMediaPayload = (asset: Prepared): unknown => {
  const glbMeta = extractModelGlbMeta(asset);
  return {
    document: asset.document,
    ...(glbMeta ? { glbMeta } : {}),
    ...(asset.equipment ? { equipment: asset.equipment } : {}),
  };
};

const mediaPayload = (asset: Prepared, v: ViewOptions): unknown => {
  if (asset.document) {
    if (v.texture) return { png: resolveTexture(asset.document, v.texture) };
    if (asset.product?.kind === 'structure') {
      return structurePayload(asset.product.structure, v);
    }
    return modelMediaPayload(asset);
  }
  if (asset.sprite) {
    const png =
      v.stage === 'silhouette' || v.stage === 'shade' || v.stage === 'grain'
        ? asset.sprite.stages[v.stage]
        : asset.sprite.png;
    return { png: Buffer.from(png).toString('base64') };
  }
  if (asset.product?.kind === 'sound') return soundWavePayload(asset, v);
  if (asset.product?.kind === 'vfx') {
    const { vfx } = asset.product;
    return {
      vfx: {
        glb: emitVfxGlb(vfx),
        durationSeconds: vfx.durationSeconds,
        loop: vfx.loop,
        flipbookManifest: vfx.flipbookManifest,
      },
    };
  }
  throw new BuildFailure('observe.kind', 'Unsupported asset', 2);
};

const MODEL_ONLY_VIEW_KEYS = [
  'camera',
  'azimuth',
  'elevation',
  'zoom',
  'clip',
  'time',
  'wireframe',
  'skeleton',
  'textures',
  'texture',
] as const;

const assertNonModelViewDefaults = (v: ViewOptions, allowVfx: boolean): void => {
  for (const key of MODEL_ONLY_VIEW_KEYS) {
    if (
      allowVfx &&
      (key === 'camera' ||
        key === 'azimuth' ||
        key === 'elevation' ||
        key === 'zoom' ||
        key === 'time')
    ) {
      continue;
    }
    if (v[key] !== DEFAULT_VIEW[key])
      throw new BuildFailure('observe.option', key + ' requires a model or structure', 2);
  }
};

const STRUCTURE_ONLY_SHEETS = new Set(['exterior', 'cutaway', 'interior']);
const WORLD_SUPPORTED_BACKGROUNDS = new Set(['environment', 'transparent']);
const SPRITE_STAGES = new Set<ViewOptions['stage']>(['final', 'silhouette', 'shade', 'grain']);
const WORLD_STAGES = new Set<ViewOptions['stage']>(WORLD_TIME_STAGES);

const assertWorldRenderOptions = (v: ViewOptions, gif: boolean): void => {
  if (gif)
    throw new BuildFailure('observe.option', 'world preview does not support kind = "gif"', 2);
  if (v.sheet !== undefined)
    throw new BuildFailure(
      'observe.option',
      `world preview does not support sheet = "${v.sheet}"`,
      2,
    );
  if (!WORLD_SUPPORTED_BACKGROUNDS.has(v.background))
    throw new BuildFailure(
      'observe.option',
      `world preview does not support background = "${v.background}"`,
      2,
    );
  if (v.environment !== DEFAULT_VIEW.environment)
    throw new BuildFailure(
      'observe.option',
      `world preview does not support environment = "${v.environment}"`,
      2,
    );
  if (v.fps !== DEFAULT_VIEW.fps || v.duration !== undefined)
    throw new BuildFailure('observe.option', 'world preview does not support fps or duration', 2);
  if (v.stage !== 'final' && !WORLD_STAGES.has(v.stage))
    throw new BuildFailure(
      'observe.option',
      `world preview does not support stage = "${v.stage}"`,
      2,
    );
  if ((v.position !== undefined) !== (v.target !== undefined))
    throw new BuildFailure(
      'observe.option',
      'world preview position and target must be specified together',
      2,
    );
  if (
    v.camera !== 'top' &&
    v.camera !== 'perspective' &&
    WORLD_DIRECTIONAL_AZIMUTH[v.camera] === undefined
  ) {
    throw new BuildFailure(
      'observe.option',
      `world preview does not support camera = "${v.camera}"`,
      2,
    );
  }
};

const assertSheetOptions = (asset: Prepared, v: ViewOptions, gif: boolean): void => {
  if (v.sheet === 'turnaround' && asset.kind !== 'model' && asset.kind !== 'structure')
    throw new BuildFailure('observe.option', 'sheet turnaround requires a model or structure', 2);
  if (v.sheet && STRUCTURE_ONLY_SHEETS.has(v.sheet) && asset.kind !== 'structure')
    throw new BuildFailure('observe.option', `sheet ${v.sheet} requires a structure source`, 2);
  if (gif && v.sheet !== undefined)
    throw new BuildFailure('observe.option', 'sheet requires still render, not gif', 2);
};

const assertStageAndFramingOptions = (asset: Prepared, v: ViewOptions): void => {
  if (asset.kind === 'sprite' && !SPRITE_STAGES.has(v.stage)) {
    throw new BuildFailure(
      'observe.option',
      `sprite preview does not support stage = "${v.stage}"`,
      2,
    );
  }
  if (asset.kind !== 'sprite' && asset.kind !== 'world' && v.stage !== 'final') {
    throw new BuildFailure('observe.option', 'stage requires a sprite or world source', 2);
  }
  const hasWorldCam = v.position !== undefined || v.target !== undefined || v.fov !== undefined;
  if (asset.kind !== 'world' && hasWorldCam) {
    throw new BuildFailure('observe.option', 'position, target, and fov require a world source', 2);
  }
};

const assertRenderOptions = (asset: Prepared, v: ViewOptions, gif: boolean): void => {
  if (asset.kind !== 'model' && asset.kind !== 'structure') {
    assertNonModelViewDefaults(v, asset.kind === 'vfx' || asset.kind === 'world');
  }
  if (v.cutaway !== undefined && asset.kind !== 'structure')
    throw new BuildFailure('observe.option', 'cutaway requires a structure source', 2);
  assertSheetOptions(asset, v, gif);
  if (asset.kind === 'model' && v.mode === 'build') {
    const err = validateModelBuildPreview({ ...v, gif });
    if (err) throw new BuildFailure('observe.option', err, 2);
  }
  if (asset.kind === 'world') assertWorldRenderOptions(v, gif);
  if (asset.kind !== 'model' && asset.equipment)
    throw new BuildFailure('observe.option', 'equipment requires a model source', 2);
  assertStageAndFramingOptions(asset, v);
  assertWorldWeatherOptions(asset.kind, v);
  if (asset.kind !== 'sound' && v.variant !== undefined)
    throw new BuildFailure('observe.option', 'variant requires a sound source', 2);
};

/** Synchronous 2D top-down world diagnostic map capture. */
export const renderWorldTopMedia = (
  world: Parameters<typeof renderWorldTopMapPng>[0],
  v: ViewOptions,
): Uint8Array => renderWorldTopMapPng(world, v.width, v.height, v.background === 'transparent');

const assertMediaBudget = (bytes: number): void => {
  if (bytes > renderCapabilities.limits.mediaBytes)
    throw new BuildFailure('observe.budget', `Media exceeds ${MEDIA_LIMIT_MIB} MiB`, 3);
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
  const abort = () => {
    void renderer.close();
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
    traceRender('browser start');
    await renderer.start();
    traceRender('browser ready');
    await renderer.evaluate('AshfoxObserver.load(' + encodeTransportJson(loadPayload) + ')');
    traceRender('payload loaded');
    const reply = await renderer.evaluate(
      'AshfoxObserver.capture(' + JSON.stringify(v) + ',' + gif + ')',
    );
    if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
    return decodeChromeMedia(reply);
  } finally {
    signal.removeEventListener('abort', abort);
  }
};

interface WorldObserveSource {
  readonly world: WorldProduct;
  readonly bundle?: WorldGltfBundle;
  readonly sourcePath: string;
}

const renderWorldWebglMedia = async (
  { world, bundle, sourcePath }: WorldObserveSource,
  sourceFiles: Prepared['files'],
  v: ViewOptions,
  renderer: ChromeRenderer,
  signal: AbortSignal,
): Promise<Media> => {
  if (!bundle) {
    throw new BuildFailure('observe.world', 'World view bundle was not prepared', 3);
  }
  const view = resolveWorldViewCamera(world, v);
  const { camPos, lookAt } = view;
  const server = await startWorldAssetServer(
    world,
    bundle,
    sourcePath,
    sourceFiles,
    selectVisibleSettlementStructures(world, view),
  );
  traceRender('world asset server up');
  try {
    return await captureChromeMedia(
      renderer,
      {
        world: {
          manifestUrl: server.manifestUrl,
          structures: server.structures,
          camPos,
          lookAt,
          ...(v.fov !== undefined ? { fovDeg: v.fov } : {}),
          ...(v.stage !== 'final' ? { stage: v.stage } : {}),
          transparent: v.background === 'transparent',
        },
      },
      v,
      false,
      signal,
    );
  } finally {
    await server.close();
  }
};

const renderWorldObserveMedia = (
  product: WorldObserveSource,
  sourceFiles: Prepared['files'],
  v: ViewOptions,
  renderer: ChromeRenderer,
  signal: AbortSignal,
): Promise<Media> | Media =>
  v.camera === 'top'
    ? { mime: 'image/png', bytes: renderWorldTopMedia(product.world, v) }
    : renderWorldWebglMedia(product, sourceFiles, v, renderer, signal);

export const renderMedia = async (
  asset: Prepared,
  viewName: string,
  renderer: ChromeRenderer,
  signal: AbortSignal,
): Promise<Media> => {
  const spec = asset.declarations.previews.find((p) => p.name === viewName);
  if (!spec && viewName !== 'default') {
    const declared = ['default', ...asset.declarations.previews.map((p) => p.name)];
    throw new BuildFailure(
      'observe.view',
      `Unknown preview view: ${viewName}.${formatDidYouMean(viewName, declared)} Declared views: ${declared.join(', ')}`,
      2,
    );
  }
  const gif = spec?.kind === 'gif';
  const v = buildPreviewView(spec);
  assertRenderOptions(asset, v, gif);
  if (v.sheet === 'inspect' && asset.sprite) {
    const s = asset.sprite;
    if (!s.audit) throw new BuildFailure('observe.audit', 'Sprite audit was not prepared', 2);
    const raster: CanonicalTextureRaster = {
      width: s.receipt.width,
      height: s.receipt.height,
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
    return renderWorldObserveMedia(asset.worldView, asset.files, v, renderer, signal);
  if (asset.product?.kind === 'world')
    return renderWorldObserveMedia(asset.product, asset.files, v, renderer, signal);
  return captureChromeMedia(renderer, mediaPayload(asset, v), v, gif, signal);
};
