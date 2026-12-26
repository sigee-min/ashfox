import type { CanonicalTextureRaster } from '../../textures/textureRecipe/raster';
import type { SpriteDiagnostic, SpriteProfile } from '../../project/sprite/contract';

import type { SpriteAtlasFrame, SpriteAtlasWire } from '../../../../library/sdk/spec/spriteAtlas';

interface SpriteReceipt {
  readonly id: string;
  readonly profile: SpriteProfile;
  readonly sourceHash: string;
  readonly closureHash: string;
  readonly policy: string;
  readonly buildKey: string;
  readonly productHash: string;
  readonly pngHash: string;
  readonly width: number;
  readonly height: number;
  readonly colors: number;
  readonly bounds: readonly [number, number, number, number];
}

export interface SpriteProduct {
  readonly id: string;
  readonly profile: SpriteProfile;
  readonly frames: readonly (Omit<SpriteAtlasFrame, 'trim' | 'packed'> & {
    readonly id: string;
    readonly png: Uint8Array;
    readonly bounds?: SpriteReceipt['bounds'];
  })[];
  readonly clips: SpriteAtlasWire['clips'];
  readonly raster: CanonicalTextureRaster;
  readonly png: Uint8Array;
  /** Unique straight RGBA samples packed as unsigned 0xRRGGBBAA. */
  readonly palette: readonly number[];
  readonly separation: number;
  readonly deliberate: (index: number) => boolean;
  readonly receipt: SpriteReceipt;
}

export type SpriteBuild =
  | { readonly ok: true; readonly sourceHash: string; readonly products: readonly SpriteProduct[] }
  | { readonly ok: false; readonly diagnostics: readonly SpriteDiagnostic[] };
