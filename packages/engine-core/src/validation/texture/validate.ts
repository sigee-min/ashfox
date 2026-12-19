import type { ProjectDocument } from '../../model';
import {
  TEXTURE_MAX_RESOLUTION,
  texturePaintBudget,
  preserveRasterDetailLimit,
  preserveRasterTotalDetailLimit,
} from '../../textures/limits';
import { COLOR_PATTERN, isNonEmptyString, isSafeBlobBucket, isSafeBlobKey } from '../shared/value';
import type { FindingSink, IdRegistrar } from '../contract';

type Texture = ProjectDocument['textures'][string];
type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

const isOutsideTexture = (r: Rect, tex: Texture): boolean =>
  r.x < 0 ||
  r.y < 0 ||
  r.width <= 0 ||
  r.height <= 0 ||
  r.x + r.width > tex.width ||
  r.y + r.height > tex.height;

const isValidAlphaValue = (alpha: number, soft: boolean): boolean =>
  soft ? Number.isSafeInteger(alpha) && alpha >= 0 && alpha <= 255 : alpha === 0 || alpha === 255;

const isValidDimension = (v: number): boolean =>
  Number.isInteger(v) && v > 0 && v <= TEXTURE_MAX_RESOLUTION;

/** Registers entry IDs up to the first invalid entry, as the bounded scan stops there. */
const hasInvalidEntry = <T extends { readonly id: string }>(
  entries: readonly T[],
  limit: number,
  path: string,
  registerId: IdRegistrar,
  isInvalid: (entry: T) => boolean,
): boolean =>
  !Array.isArray(entries) ||
  entries.length > limit ||
  entries.some((entry, i) => {
    registerId(entry.id, `${path}.${i}`);
    return isInvalid(entry);
  });

export const validateTextures = (
  document: ProjectDocument,
  add: FindingSink,
  registerId: IdRegistrar,
): void => {
  const density = document.settings.surfacePixelDensity;
  const limit = preserveRasterDetailLimit(density);
  const totalLimit = preserveRasterTotalDetailLimit(density);
  let preserveDetails = 0;
  for (const [assetKey, texture] of Object.entries(document.textures)) {
    const path = `textures.${assetKey}`;
    registerId(texture.id, path);
    if (texture.raster !== undefined) {
      preserveDetails += texture.raster.canvasDetails.length;
      if (preserveDetails > totalLimit) {
        add({
          code: 'texture.invalid_raster',
          severity: 'error',
          message: 'Preserve-mode raster details exceed the bounded asset budget.',
          path: 'textures',
          assetIds: [texture.id],
        });
      }
    }
    if (assetKey !== texture.id) {
      add({
        code: 'identity.key_mismatch',
        severity: 'error',
        message: `Texture map key "${assetKey}" does not match ID "${texture.id}".`,
        path,
        assetIds: [texture.id],
      });
    }
    if (!isValidDimension(texture.width) || !isValidDimension(texture.height)) {
      add({
        code: 'texture.invalid_dimensions',
        severity: 'error',
        message: `Texture dimensions must be positive integers no larger than ${TEXTURE_MAX_RESOLUTION}.`,
        path,
        assetIds: [texture.id],
      });
    }
    const { source } = texture;
    if (
      !isNonEmptyString(source.bucket) ||
      !isNonEmptyString(source.key) ||
      !isNonEmptyString(source.contentType) ||
      !isNonEmptyString(source.contentHash) ||
      !isSafeBlobBucket(source.bucket) ||
      !isSafeBlobKey(source.key) ||
      (source.byteLength !== undefined &&
        (!Number.isInteger(source.byteLength) || source.byteLength < 0))
    ) {
      add({
        code: 'texture.invalid_blob',
        severity: 'error',
        message:
          'Texture blob references require safe logical bucket/key values, contentType, contentHash, and a non-negative byteLength.',
        path: `${path}.source`,
        assetIds: [texture.id],
      });
    }
    if (!texture.raster) continue;
    const soft = texture.raster.alphaMode === 'soft';
    const admits = texturePaintBudget(texture.width, texture.height);
    const invalidCanvas = hasInvalidEntry(
      texture.raster.canvasDetails,
      limit,
      `${path}.raster.canvasDetails`,
      registerId,
      (d) =>
        !COLOR_PATTERN.test(d.color) ||
        !isValidAlphaValue(d.alpha, soft) ||
        !Number.isInteger(d.x) ||
        !Number.isInteger(d.y) ||
        !Number.isInteger(d.width) ||
        !Number.isInteger(d.height) ||
        isOutsideTexture(d, texture) ||
        !admits(d),
    );
    const invalidMasks = hasInvalidEntry(
      texture.raster.alphaMasks ?? [],
      limit,
      `${path}.raster.alphaMasks`,
      registerId,
      (m) =>
        !admits(m) ||
        !isNonEmptyString(m.id) ||
        !Number.isSafeInteger(m.x) ||
        !Number.isSafeInteger(m.y) ||
        !Number.isSafeInteger(m.width) ||
        !Number.isSafeInteger(m.height) ||
        isOutsideTexture(m, texture) ||
        !/^[01]+$/.test(m.bits) ||
        m.bits.length !== m.width * m.height,
    );
    if (
      !COLOR_PATTERN.test(texture.raster.background) ||
      !isValidAlphaValue(texture.raster.backgroundAlpha, soft) ||
      invalidCanvas ||
      invalidMasks
    ) {
      add({
        code: 'texture.invalid_raster',
        severity: 'error',
        message: 'Texture raster colors, alpha, and canvas details must match their dimensions.',
        path: `${path}.raster`,
        assetIds: [texture.id],
      });
    }
  }
};
