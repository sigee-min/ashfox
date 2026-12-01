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

/** Parse and validate a `.sprite.json` sidecar emitted by `spriteDeliveryStrategy`. */
export const parseSpriteNineSlice = (bytes: Uint8Array): SpriteNineSliceMargins => {
  const parsed: unknown = JSON.parse(decodeUtf8(bytes));
  if (!isClosedContractRecord(parsed) || !hasExactContractKeys(parsed, new Set(['nineSlice']))) {
    throw new BuildFailure('pack.source', 'Invalid sprite sidecar record');
  }
  const slice = parsed.nineSlice;
  if (
    !isClosedContractRecord(slice) ||
    !hasExactContractKeys(slice, new Set(['left', 'right', 'top', 'bottom']))
  ) {
    throw new BuildFailure('pack.source', 'Invalid sprite nineSlice margins');
  }
  const { left, right, top, bottom } = slice;
  if (
    !isNonNegativeInt(left) ||
    !isNonNegativeInt(right) ||
    !isNonNegativeInt(top) ||
    !isNonNegativeInt(bottom)
  ) {
    throw new BuildFailure('pack.source', 'Sprite nineSlice margins must be non-negative integers');
  }
  return { left, right, top, bottom };
};

export const spriteDeliveryStrategy: ProductDeliveryStrategy<ProductByKind['sprite']> = {
  kind: 'sprite',
  assertGate: (targetName, product) => {
    const audit = evaluateSpriteQuality(product.sprite);
    if (!audit.passed) {
      throw new BuildFailure('quality.gate', formatSpriteGateFailure(targetName, audit), 3);
    }
  },
  compileArtifacts: (target, product) => {
    const files: Artifact[] = [{ path: `${target.name}.png`, bytes: product.sprite.png }];
    if (product.sprite.nineSlice) {
      files.push({
        path: `${target.name}.sprite.json`,
        bytes: encodeUtf8(json({ nineSlice: product.sprite.nineSlice })),
      });
    }
    return { files: appendHooksArtifact(files, target.name, product.hooks) };
  },
  buildMetadata: (product) => ({
    width: product.sprite.receipt.width,
    height: product.sprite.receipt.height,
  }),
};
