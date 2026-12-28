import {
  evaluateSpriteQuality,
  formatSpriteGateFailure,
  type SpriteProduct,
} from '@ashfox/engine-core/exports/nonWorld';
import { decodePngBytesRgba, encodeAtlasPng } from '@ashfox/engine-core/exports/atlas';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { json } from '../../shared/digest';
import { BuildFailure, type Artifact } from '../contract';
import {
  appendHooksArtifact,
  type NonWorldProductByKind,
  type ProductDeliveryStrategy,
} from './contract';

// One full canvas per row, in frame order. Stills retain the compiler's PNG.
function spriteSheet({ frames, receipt: { width, height } }: SpriteProduct) {
  if (frames.length === 1) return frames[0]!.png;
  const area = width * height * frames.length;
  if (!frames.length || area > 2048 ** 2)
    throw new BuildFailure('pack.atlas_capacity', 'Sprite decoded pixel budget exceeded');
  const rgba = new Uint8Array(area * 4);
  frames.forEach(({ png }, index) => {
    const decoded = decodePngBytesRgba(png);
    if (decoded?.width !== width || decoded.height !== height)
      throw new BuildFailure('pack.source', 'Sprite canvas mismatch');
    rgba.set(decoded.rgba, index * width * height * 4);
  });
  return encodeAtlasPng(width, height * frames.length, rgba);
}

export const SPRITE_ARTIFACT_SUFFIXES = {
  png: '.png',
  frames: '.sprite.json',
  hooks: '.hooks.json',
} as const;

export type SpriteArtifactSuffix =
  (typeof SPRITE_ARTIFACT_SUFFIXES)[keyof typeof SPRITE_ARTIFACT_SUFFIXES];

const spriteArtifactPaths = (name: string) => ({
  png: `${name}${SPRITE_ARTIFACT_SUFFIXES.png}`,
  frames: `${name}${SPRITE_ARTIFACT_SUFFIXES.frames}`,
});

export function assertSpriteQuality(
  name: string,
  art: Parameters<typeof evaluateSpriteQuality>[0],
  options?: Parameters<typeof evaluateSpriteQuality>[1],
) {
  const audit = evaluateSpriteQuality(art, options);
  if (!audit.passed)
    throw new BuildFailure('quality.gate', formatSpriteGateFailure(name, audit), 3);
}

export const spriteDeliveryStrategy: ProductDeliveryStrategy<NonWorldProductByKind['sprite']> = {
  kind: 'sprite',
  assertGate: (name, product, settings) =>
    assertSpriteQuality(name, product.sprite, settings ? { settings } : undefined),
  compileArtifacts: (target, product) => {
    const paths = spriteArtifactPaths(target.name);
    const { frames, clips } = product.sprite;
    const files: Artifact[] = [
      { path: paths.png, bytes: spriteSheet(product.sprite) },
      {
        path: paths.frames,
        bytes: encodeUtf8(json({ frames: frames.map(({ png, ...frame }) => frame), clips })),
      },
    ];
    return { files: appendHooksArtifact(files, target.name, product.hooks) };
  },
  buildMetadata: (product) => ({
    width: product.sprite.receipt.width,
    height: product.sprite.receipt.height,
    profile: product.sprite.profile,
  }),
};
