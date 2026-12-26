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
} from './shared';

const validateTextureDimension = (value: unknown, path: string, context: ContractContext): void => {
  expectFiniteNumber(value, path, context);
  if (typeof value === 'number' && !isTextureDimension(value)) {
    reject(context, path, `${path} must be a safe integer from 1 to ${TEXTURE_MAX_RESOLUTION}.`);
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
  } else if (value !== 0 && value !== 255) {
    reject(context, path, `${path} must be 0 or 255.`);
  }
};

const isPositiveInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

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

const expectBounded = (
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
  if (hasOwn(record, 'alphaMode'))
    expectLiteral(record.alphaMode, ['binary', 'soft'], `${path}.alphaMode`, context);
  expectString(record.background, `${path}.background`, context);
  expectFiniteNumber(record.backgroundAlpha, `${path}.backgroundAlpha`, context);
  validateRasterAlpha(record.backgroundAlpha, `${path}.backgroundAlpha`, soft, context);
  const details = expectArray(record.canvasDetails, `${path}.canvasDetails`, context);
  details?.forEach((entry, i) => {
    const dp = `${path}.canvasDetails[${i}]`;
    const d = closedRecord(
      entry,
      dp,
      ['id', 'color', 'alpha', 'x', 'y', 'width', 'height'],
      [],
      context,
    );
    if (!d) return;
    expectString(d.id, `${dp}.id`, context);
    expectString(d.color, `${dp}.color`, context);
    expectFiniteNumber(d.alpha, `${dp}.alpha`, context);
    validateRasterAlpha(d.alpha, `${dp}.alpha`, soft, context);
    for (const k of ['x', 'y', 'width', 'height'] as const)
      expectFiniteNumber(d[k], `${dp}.${k}`, context);
  });
  if (!hasOwn(record, 'alphaMasks')) return;
  const masks = expectArray(record.alphaMasks, `${path}.alphaMasks`, context);
  masks?.forEach((entry, i) => {
    const mp = `${path}.alphaMasks[${i}]`;
    const mask = closedRecord(entry, mp, ['id', 'x', 'y', 'width', 'height', 'bits'], [], context);
    if (!mask) return;
    expectString(mask.id, `${mp}.id`, context);
    expectString(mask.bits, `${mp}.bits`, context);
    for (const k of ['x', 'y', 'width', 'height'] as const) {
      expectFiniteNumber(mask[k], `${mp}.${k}`, context);
      if (typeof mask[k] === 'number' && !Number.isSafeInteger(mask[k])) {
        reject(context, `${mp}.${k}`, `${mp}.${k} must be an exact integer.`);
      }
    }
    if (typeof mask.width === 'number' && mask.width <= 0)
      reject(context, `${mp}.width`, `${mp}.width must be positive.`);
    if (typeof mask.height === 'number' && mask.height <= 0)
      reject(context, `${mp}.height`, `${mp}.height must be positive.`);
    if (typeof mask.bits === 'string') {
      if (!/^[01]+$/.test(mask.bits))
        reject(context, `${mp}.bits`, `${mp}.bits must contain only 0 and 1.`);
      if (
        isPositiveInt(mask.width) &&
        isPositiveInt(mask.height) &&
        mask.bits.length !== mask.width * mask.height
      ) {
        reject(context, `${mp}.bits`, `${mp}.bits must exactly fill the mask rectangle.`);
      }
    }
    if (
      typeof textureWidth === 'number' &&
      typeof textureHeight === 'number' &&
      typeof mask.x === 'number' &&
      typeof mask.y === 'number' &&
      typeof mask.width === 'number' &&
      typeof mask.height === 'number' &&
      (mask.x < 0 ||
        mask.y < 0 ||
        mask.x + mask.width > textureWidth ||
        mask.y + mask.height > textureHeight)
    ) {
      reject(context, mp, `${mp} must stay inside its texture atlas.`);
    }
  });
};

const validateTexturePbr = (value: unknown, pp: string, context: ContractContext): void => {
  const pbr = closedRecord(
    value,
    pp,
    ['roughness', 'metallic'],
    [...PBR_MAP_KEYS, 'normalScale', 'pomDepthM'],
    context,
  );
  if (!pbr) return;
  expectBounded(pbr.roughness, `${pp}.roughness`, 1, context);
  expectBounded(pbr.metallic, `${pp}.metallic`, 1, context);
  for (const key of PBR_MAP_KEYS) {
    if (hasOwn(pbr, key)) validatePbrMapRaster(pbr[key], `${pp}.${key}`, context);
  }
  if (hasOwn(pbr, 'pomDepthM') && !validPomDepth(pbr.pomDepthM)) {
    reject(context, childPath(pp, 'pomDepthM'), 'Expected relief depth in (0, 0.05] metres.');
  }
  if (hasOwn(pbr, 'normalScale')) expectBounded(pbr.normalScale, `${pp}.normalScale`, 2, context);
};

const validateTextureMode = (
  record: Record<string, unknown>,
  path: string,
  context: ContractContext,
) => {
  expectLiteral(
    record.renderMode,
    ['default', 'emissive', 'additive', 'layered'],
    `${path}.renderMode`,
    context,
  );
  if (
    hasOwn(record, 'emissionOnly') &&
    (!isPositiveInt(record.emissionOnly) || record.renderMode !== 'emissive')
  )
    reject(
      context,
      `${path}.emissionOnly`,
      'Expected a positive integer gain on an emissive texture.',
    );
  expectLiteral(record.renderSides, ['auto', 'front', 'double'], `${path}.renderSides`, context);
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
    ['pbr', 'raster', 'metadata', 'emissionOnly', 'surfaceRoles', 'defaultSurfaceRole'],
    context,
  );
  if (!record) return;
  expectString(record.id, `${path}.id`, context);
  expectString(record.name, `${path}.name`, context);
  validateTextureDimension(record.width, `${path}.width`, context);
  validateTextureDimension(record.height, `${path}.height`, context);
  const srcPath = `${path}.source`;
  const src = closedRecord(
    record.source,
    srcPath,
    ['bucket', 'key', 'contentType', 'contentHash'],
    ['byteLength'],
    context,
  );
  if (src) {
    for (const k of ['bucket', 'key', 'contentType', 'contentHash'] as const)
      expectString(src[k], `${srcPath}.${k}`, context);
    if (hasOwn(src, 'byteLength'))
      expectFiniteNumber(src.byteLength, `${srcPath}.byteLength`, context);
  }
  expectBoolean(record.visible, `${path}.visible`, context);
  expectLiteral(record.sampling, ['nearest', 'linear'], `${path}.sampling`, context);
  expectLiteral(record.colorSpace, ['srgb', 'linear'], `${path}.colorSpace`, context);
  validateTextureMode(record, path, context);
  if (hasOwn(record, 'pbr')) validateTexturePbr(record.pbr, `${path}.pbr`, context);
  if (hasOwn(record, 'raster'))
    validateTextureRaster(record.raster, `${path}.raster`, context, record.width, record.height);
  if (hasOwn(record, 'metadata')) {
    const mp = `${path}.metadata`;
    const meta = closedRecord(
      record.metadata,
      mp,
      [],
      [
        'previewColor',
        'canonicalRgbaSha256',
        'canonicalPngSha256',
        'ashfoxUnlit',
        'ashfoxBlendMode',
      ],
      context,
    );
    if (meta) {
      for (const [key, entry] of Object.entries(meta)) {
        if (
          typeof entry !== 'string' &&
          typeof entry !== 'boolean' &&
          !(typeof entry === 'number' && Number.isFinite(entry))
        ) {
          const ep = childPath(mp, key);
          reject(context, ep, `${ep} must be a finite JSON scalar.`);
        }
      }
    }
  }
  if (hasOwn(record, 'surfaceRoles')) {
    const rp = `${path}.surfaceRoles`;
    const list = expectArray(record.surfaceRoles, rp, context);
    list?.forEach((item, i) => {
      const ep = `${rp}[${i}]`;
      const entry = closedRecord(item, ep, ['rect', 'role'], [], context);
      if (!entry) return;
      const rect = expectArray(entry.rect, `${ep}.rect`, context);
      if (rect) {
        if (rect.length !== 4) reject(context, `${ep}.rect`, `${ep}.rect must contain 4 numbers.`);
        else rect.forEach((v, j) => expectFiniteNumber(v, `${ep}.rect[${j}]`, context));
      }
      expectString(entry.role, `${ep}.role`, context);
    });
  }
  if (hasOwn(record, 'defaultSurfaceRole'))
    expectString(record.defaultSurfaceRole, `${path}.defaultSurfaceRole`, context);
};

export const validateTextures = (value: unknown, context: ContractContext): void => {
  if (isClosedContractRecord(value) && Object.values(value).length > 64) {
    reject(context, 'textures', 'textures must contain at most 64 assets.');
  }
  validateRecordMap(value, 'textures', context, (entry, path) => {
    validateTexture(entry, path, context);
  });
};
