import {
  evaluateSpriteQuality,
  formatSpriteGateFailure,
  spriteNineSliceError,
  type SpriteNineSlice,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  decodeUtf8,
  encodeUtf8,
  hasExactContractKeys,
  isClosedContractRecord,
} from '@ashfox/internal-contracts';
import { json } from '../../shared/digest';
import { BuildFailure, type Artifact } from '../contract';
import {
  appendHooksArtifact,
  type NonWorldProductByKind,
  type ProductDeliveryStrategy,
} from './contract';

/** Parse and validate a `.sprite.json` sidecar emitted by `spriteDeliveryStrategy`. */
export const parseSpriteNineSlice = (
  bytes: Uint8Array,
  bounds: { readonly width: number; readonly height: number },
): SpriteNineSlice => {
  if (!bounds) throw new BuildFailure('pack.source', 'Sprite sidecar requires dimensions');
  const parsed: unknown = JSON.parse(decodeUtf8(bytes));
  if (!isClosedContractRecord(parsed) || !hasExactContractKeys(parsed, new Set(['nineSlice']))) {
    throw new BuildFailure('pack.source', 'Invalid sprite sidecar record');
  }
  const err = spriteNineSliceError(parsed.nineSlice, bounds);
  if (err !== null || !isClosedContractRecord(parsed.nineSlice)) {
    throw new BuildFailure('pack.source', err ?? 'Invalid sprite nineSlice');
  }
  const { left, right, top, bottom } = parsed.nineSlice;
  return {
    left: Number(left),
    right: Number(right),
    top: Number(top),
    bottom: Number(bottom),
  };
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

export const spriteDeliveryStrategy: ProductDeliveryStrategy<NonWorldProductByKind['sprite']> = {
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
