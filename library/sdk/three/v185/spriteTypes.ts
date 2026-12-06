import type * as THREE from 'three';

export type AshfoxSpriteFilter = 'nearest' | 'linear';

export interface AshfoxNineSlice {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface AshfoxSpriteAtlasFrame {
  readonly frame: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  readonly uv: readonly [number, number, number, number];
  readonly nineSlice?: AshfoxNineSlice;
}

export interface AshfoxSpriteAtlasDoc {
  readonly format: 'ashfox-sprite-atlas';
  readonly version: 1;
  readonly uvOrigin: 'top-left';
  readonly image: string;
  readonly width: number;
  readonly height: number;
  readonly padding: number;
  readonly sprites: Readonly<Record<string, AshfoxSpriteAtlasFrame>>;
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
  readonly doc: AshfoxSpriteAtlasDoc;
  frameUv(id: string): readonly [number, number, number, number] | undefined;
}
