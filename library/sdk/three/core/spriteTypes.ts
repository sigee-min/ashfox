import type * as THREE from 'three';
import type { SpriteAtlasWire } from '../../spec/spriteAtlas';

export type AshfoxSpriteFilter = 'nearest' | 'linear';

export interface AshfoxNineSlice {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface AshfoxTextureLoaderLike {
  loadAsync(url: string): Promise<THREE.Texture>;
}

export interface AshfoxSprite {
  readonly id: string;
  readonly texture: THREE.Texture;
  readonly width: number;
  readonly height: number;
  readonly pixelsPerUnit: number;
  readonly worldSize: readonly [number, number];
  readonly nineSlice?: AshfoxNineSlice;
}

/** `frameUv` returns [u0, v0, u1, v1] in three.js UV space (bottom-left origin, flipY texture). */
export interface AshfoxSpriteAtlas {
  readonly texture: THREE.Texture;
  /** The envelope validated by `readSpriteAtlas` (`spec/spriteAtlas.ts`). */
  readonly doc: SpriteAtlasWire;
  frameUv(id: string): readonly [number, number, number, number] | undefined;
}
