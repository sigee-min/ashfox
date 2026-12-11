import { evaluateSpriteQuality, formatSpriteGateFailure } from '@ashfox/engine-core';
import {
  decodeUtf8,
  encodeUtf8,
  hasExactContractKeys,
  isClosedContractRecord,
} from '@ashfox/internal-contracts';
import { json } from '../../shared/digest';
import { BuildFailure, type Artifact } from '../contract';
import { appendHooksArtifact, type ProductByKind, type ProductDeliveryStrategy } from './contract';

export interface SpriteNineSliceMargins {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Closed `{ left, right, top, bottom }` non-negative integer margins, or `null`. */
const readNineSliceMargins = (value: unknown): SpriteNineSliceMargins | null => {
  if (
    !isClosedContractRecord(value) ||
    !hasExactContractKeys(value, new Set(['left', 'right', 'top', 'bottom']))
  )
    return null;
  const { left, right, top, bottom } = value;
  return isNonNegativeInt(left) &&
    isNonNegativeInt(right) &&
    isNonNegativeInt(top) &&
    isNonNegativeInt(bottom)
    ? { left, right, top, bottom }
    : null;
};

/** The one 9-slice bounds rule: margins leave a non-empty centre on both axes. */
export const nineSliceFits = (m: SpriteNineSliceMargins, width: number, height: number): boolean =>
  m.left + m.right < width && m.top + m.bottom < height;

/** Parse and validate a `.sprite.json` sidecar emitted by `spriteDeliveryStrategy`. */
export const parseSpriteNineSlice = (bytes: Uint8Array): SpriteNineSliceMargins => {
  const parsed: unknown = JSON.parse(decodeUtf8(bytes));
  if (!isClosedContractRecord(parsed) || !hasExactContractKeys(parsed, new Set(['nineSlice']))) {
    throw new BuildFailure('pack.source', 'Invalid sprite sidecar record');
  }
  const margins = readNineSliceMargins(parsed.nineSlice);
  if (!margins) {
    throw new BuildFailure('pack.source', 'Sprite nineSlice margins must be non-negative integers');
  }
  return margins;
};

export const SPRITE_ARTIFACT_SUFFIXES = {
  png: '.png',
  nineSlice: '.sprite.json',
  hooks: '.hooks.json',
} as const;

export type SpriteArtifactSuffix =
  (typeof SPRITE_ARTIFACT_SUFFIXES)[keyof typeof SPRITE_ARTIFACT_SUFFIXES];

const spriteArtifactPaths = (name: string) => ({
  png: `${name}${SPRITE_ARTIFACT_SUFFIXES.png}`,
  nineSlice: `${name}${SPRITE_ARTIFACT_SUFFIXES.nineSlice}`,
});

export const spriteDeliveryStrategy: ProductDeliveryStrategy<ProductByKind['sprite']> = {
  kind: 'sprite',
  assertGate: (targetName, product, settings) => {
    const audit = evaluateSpriteQuality(product.sprite, settings ? { settings } : undefined);
    if (!audit.passed) {
      throw new BuildFailure('quality.gate', formatSpriteGateFailure(targetName, audit), 3);
    }
  },
  compileArtifacts: (target, product) => {
    const paths = spriteArtifactPaths(target.name);
    const files: Artifact[] = [{ path: paths.png, bytes: product.sprite.png }];
    if (product.sprite.nineSlice) {
      files.push({
        path: paths.nineSlice,
        bytes: encodeUtf8(json({ nineSlice: product.sprite.nineSlice })),
      });
    }
    return { files: appendHooksArtifact(files, target.name, product.hooks) };
  },
  buildMetadata: (product) => ({
    width: product.sprite.receipt.width,
    height: product.sprite.receipt.height,
    profile: product.sprite.profile,
  }),
};
