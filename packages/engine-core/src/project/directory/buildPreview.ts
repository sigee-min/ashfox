/** Canonical fixed parameters and allowed camera presets for model `mode = "build"` replay. */
export const MODEL_BUILD_PREVIEW_CONTRACT = {
  width: 640,
  height: 360,
  fps: 10,
  background: 'environment',
  zoom: 1,
  time: 0,
  cameras: ['perspective', 'native', 'front', 'left', 'right', 'top'] as const,
} as const;

type ModelBuildCameraMode = (typeof MODEL_BUILD_PREVIEW_CONTRACT.cameras)[number];

const MODEL_BUILD_CAMERA_SET: ReadonlySet<string> = new Set(MODEL_BUILD_PREVIEW_CONTRACT.cameras);

interface ModelBuildPreviewInput {
  readonly kind?: 'still' | 'gif';
  readonly gif?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly camera?: string;
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly background?: string;
  readonly zoom?: number;
  readonly wireframe?: boolean;
  readonly skeleton?: boolean;
  readonly textures?: boolean;
  readonly texture?: string;
  readonly clip?: string;
  readonly duration?: number;
  readonly time?: number;
  readonly sheet?: string;
}

/** Narrows a camera preset string to the supported model build-replay camera modes. */
export const isModelBuildCamera = (camera: string): camera is ModelBuildCameraMode =>
  MODEL_BUILD_CAMERA_SET.has(camera);

const hasUnsupportedBuildField = (input: ModelBuildPreviewInput): boolean => {
  const c = MODEL_BUILD_PREVIEW_CONTRACT;
  const fixedMismatch =
    (input.width ?? c.width) !== c.width ||
    (input.height ?? c.height) !== c.height ||
    (input.fps ?? c.fps) !== c.fps ||
    (input.background ?? c.background) !== c.background ||
    (input.zoom ?? c.zoom) !== c.zoom ||
    (input.time ?? c.time) !== c.time;
  const disallowedSet =
    input.azimuth !== undefined ||
    input.elevation !== undefined ||
    input.wireframe === true ||
    input.skeleton === true ||
    input.textures === false ||
    Boolean(input.clip) ||
    input.duration !== undefined;
  return fixedMismatch || disallowedSet;
};

/**
 * Single validation authority for model `mode = "build"` previews and captures.
 * Returns `null` when valid or a deterministic error message when invalid.
 */
export const validateModelBuildPreview = (input: ModelBuildPreviewInput): string | null => {
  const isGif = input.gif ?? input.kind === 'gif';
  if (!isGif) return 'model preview with mode = "build" requires kind = "gif"';
  if (input.sheet !== undefined) return 'model preview with mode = "build" does not support sheet';
  if (input.texture !== undefined) {
    return 'model preview with mode = "build" does not support texture';
  }
  if (hasUnsupportedBuildField(input)) {
    const c = MODEL_BUILD_PREVIEW_CONTRACT;
    return `Build replay uses fixed ${c.width}x${c.height}/${c.fps}fps and canonical timeline; use camera/environment presets`;
  }
  if (input.camera !== undefined && !isModelBuildCamera(input.camera)) {
    return `Build replay camera supports ${MODEL_BUILD_PREVIEW_CONTRACT.cameras.join('/')}`;
  }
  return null;
};
