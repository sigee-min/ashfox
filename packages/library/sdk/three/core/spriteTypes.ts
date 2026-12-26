import type * as THREE from 'three';
import type { SpriteNineSlice } from '../../spec/gameManifest';
import type { SpriteAtlasWire, SpritePoint } from '../../spec/spriteAtlas';

export type AshfoxSpriteFilter = 'nearest' | 'linear';

export type AshfoxNineSlice = SpriteNineSlice;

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
  pixelsPerUnit(sprite: string): number | undefined;
  /** Original source edges relative to the exact pivot, in Y-up world units. */
  sourceToWorld(id: string, point: SpritePoint): THREE.Vector2 | undefined;
  /** Caller-owned geometry, positioned at the source pivot. Share the atlas material across frames. */
  frame(id: string): THREE.PlaneGeometry | undefined;
  frameUv(id: string): readonly [number, number, number, number] | undefined;
}
