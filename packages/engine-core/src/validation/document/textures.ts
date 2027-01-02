import {
  checkMaterialPreset,
  type MaterialPreset,
} from '../../../../library/sdk/spec/materialEffects';
import { PBR_MAP_KEYS } from '../../model/texture';
import { CHANNEL_TONES } from '../../../../library/sdk/spec/channels';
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
  expectFiniteNumber(value, path, context);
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

const validateAlphaMask = (
  entry: unknown,
  mp: string,
  tw: unknown,
  th: unknown,
  ctx: ContractContext,
): void => {
  const mask = closedRecord(entry, mp, ['id', 'x', 'y', 'width', 'height', 'bits'], [], ctx);
  if (!mask) return;
  expectString(mask.id, `${mp}.id`, ctx);
  expectString(mask.bits, `${mp}.bits`, ctx);
  validateArea(mask, mp, tw, th, ctx);
};

const validateUsedArea = (
  entry: unknown,
  mp: string,
  tw: unknown,
  th: unknown,
  ctx: ContractContext,
): void => {
  const area = closedRecord(entry, mp, ['x', 'y', 'width', 'height'], ['bits'], ctx);
  if (!area) return;
  if (hasOwn(area, 'bits')) expectString(area.bits, `${mp}.bits`, ctx);
  validateArea(area, mp, tw, th, ctx);
};

/** A rectangle inside the texture, and any bits that fill it. */
const validateArea = (
  mask: Readonly<Record<string, unknown>>,
  mp: string,
  tw: unknown,
  th: unknown,
  ctx: ContractContext,
): void => {
  for (const k of ['x', 'y', 'width', 'height'] as const) {
    expectFiniteNumber(mask[k], `${mp}.${k}`, ctx);
    if (typeof mask[k] === 'number' && !Number.isSafeInteger(mask[k]))
      reject(ctx, `${mp}.${k}`, `${mp}.${k} must be an exact integer.`);
  }
  for (const k of ['width', 'height'] as const)
    if (typeof mask[k] === 'number' && mask[k] <= 0)
      reject(ctx, `${mp}.${k}`, `${mp}.${k} must be positive.`);
  if (typeof mask.bits === 'string') {
    if (!/^[01]+$/.test(mask.bits))
      reject(ctx, `${mp}.bits`, `${mp}.bits must contain only 0 and 1.`);
    if (
      isPositiveInt(mask.width) &&
      isPositiveInt(mask.height) &&
      mask.bits.length !== mask.width * mask.height
    )
      reject(ctx, `${mp}.bits`, `${mp}.bits must exactly fill the mask rectangle.`);
  }
  const dims = [tw, th, mask.x, mask.y, mask.width, mask.height];
  if (dims.every((v): v is number => typeof v === 'number')) {
    const [w, h, x, y, mw, mh] = dims as [number, number, number, number, number, number];
    if (x < 0 || y < 0 || x + mw > w || y + mh > h)
      reject(ctx, mp, `${mp} must stay inside its texture atlas.`);
  }
};

const validateChannelTones = (value: unknown, path: string, context: ContractContext): void => {
  const tones = expectArray(value, path, context);
  if (tones && tones.length !== CHANNEL_TONES)
    reject(context, path, `${path} must hold ${CHANNEL_TONES} colours.`);
  tones?.forEach((tone, i) => expectString(tone, `${path}[${i}]`, context));
};

/** The channel and tone step of a painted detail, the channel one the raster declares. */
const validatePaint = (
  value: unknown,
  path: string,
  channels: unknown,
  context: ContractContext,
): void => {
  const paint = closedRecord(value, path, ['channel', 'tone'], [], context);
  if (!paint) return;
  const { channel, tone } = paint;
  if (
    typeof channel !== 'string' ||
    !isClosedContractRecord(channels) ||
    !hasOwn(channels, channel)
  )
    reject(context, `${path}.channel`, `${path}.channel must name a channel of its raster.`);
  if (typeof tone !== 'number' || !Number.isInteger(tone) || tone < 0 || tone >= CHANNEL_TONES)
    reject(context, `${path}.tone`, `${path}.tone must be an integer 0..${CHANNEL_TONES - 1}.`);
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
    ['alphaMode', 'alphaMasks', 'used', 'channels'],
    context,
  );
  if (!record) return;
  const soft = record.alphaMode === 'soft';
  if (hasOwn(record, 'alphaMode'))
    expectLiteral(record.alphaMode, ['binary', 'soft'], `${path}.alphaMode`, context);
  expectString(record.background, `${path}.background`, context);
  validateRasterAlpha(record.backgroundAlpha, `${path}.backgroundAlpha`, soft, context);
  const details = expectArray(record.canvasDetails, `${path}.canvasDetails`, context);
  details?.forEach((entry, i) => {
    const dp = `${path}.canvasDetails[${i}]`;
    const d = closedRecord(
      entry,
      dp,
      ['id', 'color', 'alpha', 'x', 'y', 'width', 'height'],
      ['paint'],
      context,
    );
    if (!d) return;
    expectString(d.id, `${dp}.id`, context);
    expectString(d.color, `${dp}.color`, context);
    validateRasterAlpha(d.alpha, `${dp}.alpha`, soft, context);
    for (const k of ['x', 'y', 'width', 'height'] as const)
      expectFiniteNumber(d[k], `${dp}.${k}`, context);
    if (hasOwn(d, 'paint')) validatePaint(d.paint, `${dp}.paint`, record.channels, context);
  });
  if (hasOwn(record, 'channels'))
    validateRecordMap(record.channels, `${path}.channels`, context, (tones, at) =>
      validateChannelTones(tones, at, context),
    );
  if (hasOwn(record, 'used'))
    expectArray(record.used, `${path}.used`, context)?.forEach((entry, i) =>
      validateUsedArea(entry, `${path}.used[${i}]`, textureWidth, textureHeight, context),
    );
  if (!hasOwn(record, 'alphaMasks')) return;
  expectArray(record.alphaMasks, `${path}.alphaMasks`, context)?.forEach((entry, i) =>
    validateAlphaMask(entry, `${path}.alphaMasks[${i}]`, textureWidth, textureHeight, context),
  );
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
  if (hasOwn(record, 'materialEffects')) {
    try {
      checkMaterialPreset(record.materialEffects as MaterialPreset);
    } catch {
      reject(context, path, 'Invalid material effects.');
    }
  }
  expectLiteral(record.renderSides, ['auto', 'front', 'double'], `${path}.renderSides`, context);
};

const isJsonScalar = (v: unknown): boolean =>
  typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

const validateTextureMetadata = (value: unknown, mp: string, ctx: ContractContext): void => {
  const meta = closedRecord(
    value,
    mp,
    [],
    ['previewColor', 'canonicalRgbaSha256', 'canonicalPngSha256', 'ashfoxUnlit', 'ashfoxBlendMode'],
    ctx,
  );
  if (!meta) return;
  for (const [key, entry] of Object.entries(meta))
    if (!isJsonScalar(entry))
      reject(ctx, childPath(mp, key), `${childPath(mp, key)} must be a finite JSON scalar.`);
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
    ['pbr', 'raster', 'metadata', 'emissionOnly', 'materialEffects'],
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
  if (hasOwn(record, 'metadata'))
    validateTextureMetadata(record.metadata, `${path}.metadata`, context);
};

export const validateTextures = (value: unknown, context: ContractContext): void => {
  if (isClosedContractRecord(value) && Object.values(value).length > 64) {
    reject(context, 'textures', 'textures must contain at most 64 assets.');
  }
  validateRecordMap(value, 'textures', context, (entry, path) => {
    validateTexture(entry, path, context);
  });
};
