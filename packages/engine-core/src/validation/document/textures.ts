import { PBR_MAP_KEYS } from '../../model/texture';
import { validPomDepth } from '../../../../../packages/library/sdk/spec/surface';
import { isClosedContractRecord } from '@ashfox/internal-contracts';
import { exactByteLength, isTextureDimension, TEXTURE_MAX_RESOLUTION } from '../../textures/limits';

import {
  childPath,
  closedRecord,
  expectArray,
  expectBoolean,
  expectFiniteNumber,
  expectLiteral,
  expectString,
  hasOwn,
  reject,
  validateRecordMap,
  type ContractContext,
  type ContractRecord,
} from './shared';

const validateTextureDimension = (value: unknown, path: string, context: ContractContext): void => {
  expectFiniteNumber(value, path, context);
  if (typeof value === 'number' && !isTextureDimension(value)) {
    reject(
      context,
      path,
      `${path} must be a safe integer from 1 to ` + `${TEXTURE_MAX_RESOLUTION}.`,
    );
  }
};

const validateBlobRef = (value: unknown, path: string, context: ContractContext): void => {
  const record = closedRecord(
    value,
    path,
    ['bucket', 'key', 'contentType', 'contentHash'],
    ['byteLength'],
    context,
  );
  if (!record) return;
  expectString(record.bucket, `${path}.bucket`, context);
  expectString(record.key, `${path}.key`, context);
  expectString(record.contentType, `${path}.contentType`, context);
  expectString(record.contentHash, `${path}.contentHash`, context);
  if (hasOwn(record, 'byteLength')) {
    expectFiniteNumber(record.byteLength, `${path}.byteLength`, context);
  }
};

const validateRasterAlpha = (
  value: unknown,
  path: string,
  soft: boolean,
  context: ContractContext,
): void => {
  if (soft) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 255) {
      reject(context, path, `${path} must be an integer 0..255 in soft alphaMode.`);
    }
    return;
  }
  if (value !== 0 && value !== 255) {
    reject(context, path, `${path} must be 0 or 255.`);
  }
};

const validateCanvasDetail = (
  entry: unknown,
  detailPath: string,
  soft: boolean,
  context: ContractContext,
) => {
  const detail = closedRecord(
    entry,
    detailPath,
    ['id', 'color', 'alpha', 'x', 'y', 'width', 'height'],
    [],
    context,
  );
  if (!detail) return;
  expectString(detail.id, `${detailPath}.id`, context);
  expectString(detail.color, `${detailPath}.color`, context);
  expectFiniteNumber(detail.alpha, `${detailPath}.alpha`, context);
  validateRasterAlpha(detail.alpha, `${detailPath}.alpha`, soft, context);
  expectFiniteNumber(detail.x, `${detailPath}.x`, context);
  expectFiniteNumber(detail.y, `${detailPath}.y`, context);
  expectFiniteNumber(detail.width, `${detailPath}.width`, context);
  expectFiniteNumber(detail.height, `${detailPath}.height`, context);
};

const validateMaskIntegers = (mask: ContractRecord, maskPath: string, context: ContractContext) => {
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    expectFiniteNumber(mask[key], `${maskPath}.${key}`, context);
    if (typeof mask[key] === 'number' && !Number.isSafeInteger(mask[key])) {
      reject(context, `${maskPath}.${key}`, `${maskPath}.${key} must be an exact integer.`);
    }
  }
};

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const validateMaskBits = (mask: ContractRecord, maskPath: string, context: ContractContext) => {
  if (typeof mask.width === 'number' && mask.width <= 0)
    reject(context, `${maskPath}.width`, `${maskPath}.width must be positive.`);
  if (typeof mask.height === 'number' && mask.height <= 0)
    reject(context, `${maskPath}.height`, `${maskPath}.height must be positive.`);
  if (typeof mask.bits !== 'string') return;
  if (!/^[01]+$/.test(mask.bits))
    reject(context, `${maskPath}.bits`, `${maskPath}.bits must contain only 0 and 1.`);
  if (
    isPositiveInteger(mask.width) &&
    isPositiveInteger(mask.height) &&
    mask.bits.length !== mask.width * mask.height
  )
    reject(context, `${maskPath}.bits`, `${maskPath}.bits must exactly fill the mask rectangle.`);
};

const validateMaskBounds = (
  mask: ContractRecord,
  maskPath: string,
  context: ContractContext,
  textureWidth: unknown,
  textureHeight: unknown,
): void => {
  if (
    typeof textureWidth !== 'number' ||
    typeof textureHeight !== 'number' ||
    typeof mask.x !== 'number' ||
    typeof mask.y !== 'number' ||
    typeof mask.width !== 'number' ||
    typeof mask.height !== 'number'
  )
    return;
  if (
    mask.x < 0 ||
    mask.y < 0 ||
    mask.x + mask.width > textureWidth ||
    mask.y + mask.height > textureHeight
  )
    reject(context, maskPath, `${maskPath} must stay inside its texture atlas.`);
};

const validateAlphaMask = (
  entry: unknown,
  maskPath: string,
  context: ContractContext,
  textureWidth: unknown,
  textureHeight: unknown,
): void => {
  const mask = closedRecord(
    entry,
    maskPath,
    ['id', 'x', 'y', 'width', 'height', 'bits'],
    [],
    context,
  );
  if (!mask) return;
  expectString(mask.id, `${maskPath}.id`, context);
  expectString(mask.bits, `${maskPath}.bits`, context);
  validateMaskIntegers(mask, maskPath, context);
  validateMaskBits(mask, maskPath, context);
  validateMaskBounds(mask, maskPath, context, textureWidth, textureHeight);
};

const validateTextureRaster = (
  value: unknown,
  path: string,
  context: ContractContext,
  textureWidth: unknown,
  textureHeight: unknown,
): void => {
  const record = closedRecord(
    value,
    path,
    ['background', 'backgroundAlpha', 'canvasDetails'],
    ['alphaMode', 'alphaMasks'],
    context,
  );
  if (!record) return;
  const soft = record.alphaMode === 'soft';
  if (hasOwn(record, 'alphaMode')) {
    expectLiteral(record.alphaMode, ['binary', 'soft'], `${path}.alphaMode`, context);
  }
  expectString(record.background, `${path}.background`, context);
  expectFiniteNumber(record.backgroundAlpha, `${path}.backgroundAlpha`, context);
  validateRasterAlpha(record.backgroundAlpha, `${path}.backgroundAlpha`, soft, context);
  const details = expectArray(record.canvasDetails, `${path}.canvasDetails`, context);
  details?.forEach((entry, index) => {
    validateCanvasDetail(entry, `${path}.canvasDetails[${index}]`, soft, context);
  });
  if (!hasOwn(record, 'alphaMasks')) return;
  const masks = expectArray(record.alphaMasks, `${path}.alphaMasks`, context);
  masks?.forEach((entry, index) => {
    const maskPath = `${path}.alphaMasks[${index}]`;
    validateAlphaMask(entry, maskPath, context, textureWidth, textureHeight);
  });
};

const validateTextureMetadata = (value: unknown, path: string, context: ContractContext): void => {
  const metadata = closedRecord(
    value,
    path,
    [],
    ['previewColor', 'canonicalRgbaSha256', 'canonicalPngSha256', 'ashfoxUnlit', 'ashfoxBlendMode'],
    context,
  );
  if (!metadata) return;
  for (const [key, entry] of Object.entries(metadata)) {
    const entryPath = childPath(path, key);
    if (
      typeof entry === 'string' ||
      typeof entry === 'boolean' ||
      (typeof entry === 'number' && Number.isFinite(entry))
    ) {
      continue;
    }
    reject(context, entryPath, `${entryPath} must be a finite JSON scalar.`);
  }
};

export const validatePbrMapRaster = (
  value: unknown,
  path: string,
  context: ContractContext,
): void => {
  const map = closedRecord(value, path, ['width', 'height', 'rgba'], [], context);
  if (!map) return;
  validateTextureDimension(map.width, `${path}.width`, context);
  validateTextureDimension(map.height, `${path}.height`, context);
  const length = exactByteLength(map.rgba);
  if (length === null) {
    reject(context, `${path}.rgba`, `${path}.rgba must be a nonempty Uint8Array.`);
    return;
  }
  if (!isTextureDimension(map.width) || !isTextureDimension(map.height)) return;
  const expected = map.width * map.height * 4;
  if (!Number.isSafeInteger(expected) || length !== expected) {
    reject(context, `${path}.rgba`, `${path}.rgba length must equal width * height * 4.`);
  }
};

const expectBoundedNumber = (
  value: unknown,
  path: string,
  max: number,
  context: ContractContext,
): void => {
  expectFiniteNumber(value, path, context);
  if (typeof value === 'number' && (value < 0 || value > max)) {
    reject(context, path, `${path} must be between 0 and ${max}.`);
  }
};

const validateTexturePbr = (value: unknown, path: string, context: ContractContext): void => {
  const pbr = closedRecord(
    value,
    path,
    ['roughness', 'metallic'],
    [...PBR_MAP_KEYS, 'normalScale', 'pomDepthM'],
    context,
  );
  if (!pbr) return;
  expectBoundedNumber(pbr.roughness, `${path}.roughness`, 1, context);
  expectBoundedNumber(pbr.metallic, `${path}.metallic`, 1, context);
  for (const key of PBR_MAP_KEYS) {
    if (hasOwn(pbr, key)) validatePbrMapRaster(pbr[key], `${path}.${key}`, context);
  }
  if (hasOwn(pbr, 'pomDepthM')) {
    const depth = pbr.pomDepthM;
    if (!validPomDepth(depth)) {
      reject(context, childPath(path, 'pomDepthM'), 'Expected relief depth in (0, 0.05] metres.');
    }
  }
  if (hasOwn(pbr, 'normalScale')) {
    expectBoundedNumber(pbr.normalScale, `${path}.normalScale`, 2, context);
  }
};

const validateSurfaceRoles = (value: unknown, path: string, context: ContractContext): void => {
  const list = expectArray(value, path, context);
  if (!list) return;
  for (let i = 0; i < list.length; i += 1) {
    const entryPath = `${path}[${i}]`;
    const entry = closedRecord(list[i], entryPath, ['rect', 'role'], [], context);
    if (!entry) continue;
    const rect = expectArray(entry.rect, `${entryPath}.rect`, context);
    if (rect) {
      if (rect.length !== 4) {
        reject(context, `${entryPath}.rect`, `${entryPath}.rect must contain 4 numbers.`);
      } else {
        for (let j = 0; j < 4; j += 1) {
          expectFiniteNumber(rect[j], `${entryPath}.rect[${j}]`, context);
        }
      }
    }
    expectString(entry.role, `${entryPath}.role`, context);
  }
};

const validateTexture = (value: unknown, path: string, context: ContractContext): void => {
  const record = closedRecord(
    value,
    path,
    [
      'id',
      'name',
      'width',
      'height',
      'source',
      'visible',
      'sampling',
      'colorSpace',
      'renderMode',
      'renderSides',
    ],
    ['pbr', 'raster', 'metadata', 'surfaceRoles', 'defaultSurfaceRole'],
    context,
  );
  if (!record) return;
  expectString(record.id, `${path}.id`, context);
  expectString(record.name, `${path}.name`, context);
  validateTextureDimension(record.width, `${path}.width`, context);
  validateTextureDimension(record.height, `${path}.height`, context);
  validateBlobRef(record.source, `${path}.source`, context);
  expectBoolean(record.visible, `${path}.visible`, context);
  expectLiteral(record.sampling, ['nearest', 'linear'], `${path}.sampling`, context);
  expectLiteral(record.colorSpace, ['srgb', 'linear'], `${path}.colorSpace`, context);
  expectLiteral(
    record.renderMode,
    ['default', 'emissive', 'additive', 'layered'],
    `${path}.renderMode`,
    context,
  );
  expectLiteral(record.renderSides, ['auto', 'front', 'double'], `${path}.renderSides`, context);
  if (hasOwn(record, 'pbr')) {
    validateTexturePbr(record.pbr, `${path}.pbr`, context);
  }
  if (hasOwn(record, 'raster')) {
    validateTextureRaster(record.raster, `${path}.raster`, context, record.width, record.height);
  }
  if (hasOwn(record, 'metadata')) {
    validateTextureMetadata(record.metadata, `${path}.metadata`, context);
  }
  if (hasOwn(record, 'surfaceRoles')) {
    validateSurfaceRoles(record.surfaceRoles, `${path}.surfaceRoles`, context);
  }
  if (hasOwn(record, 'defaultSurfaceRole')) {
    expectString(record.defaultSurfaceRole, `${path}.defaultSurfaceRole`, context);
  }
};

export const validateTextures = (value: unknown, context: ContractContext): void => {
  if (isClosedContractRecord(value)) {
    const textures = Object.values(value);
    if (textures.length > 64) {
      reject(context, 'textures', 'textures must contain at most 64 assets.');
    }
  }
  validateRecordMap(value, 'textures', context, (entry, path) => {
    validateTexture(entry, path, context);
  });
};
