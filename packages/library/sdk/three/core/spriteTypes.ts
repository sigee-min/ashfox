import type * as THREE from 'three';
import type { SpriteNineSlice } from '../../spec/gameManifest';
import type { SpriteAtlasClip, SpriteAtlasWire, SpritePoint } from '../../spec/spriteAtlas';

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
  createBatch(capacity: number): AshfoxSpriteBatch;
  pixelsPerUnit(sprite: string): number | undefined;
  /** Original source edges relative to the exact pivot, in Y-up world units. */
  sourceToWorld(id: string, point: SpritePoint): THREE.Vector2 | undefined;
  /** Caller-owned geometry, positioned at the source pivot. Share the atlas material across frames. */
  frame(id: string): THREE.PlaneGeometry | undefined;
  frameUv(id: string): readonly [number, number, number, number] | undefined;
}

/** Coordinates are relative to the instance pivot in Y-up world units. */
export interface AshfoxSpriteSample {
  readonly frame: string;
  readonly tick: number;
  readonly stopped: boolean;
  readonly events: IterableIterator<SpriteAtlasClip['events'][number]>;
  readonly sockets: ReadonlyMap<string, THREE.Vector2>;
  readonly hitboxes: readonly {
    readonly kind: 'hit' | 'hurt' | 'solid';
    readonly bounds: THREE.Box2;
  }[];
}

/** Add mesh to the scene and position slots with setMatrixAt. The atlas owns the texture. */
export interface AshfoxSpriteBatch {
  readonly mesh: THREE.InstancedMesh;
  /** Start or replace a clip, returning its initial events once. */
  play(slot: number, clip: string): AshfoxSpriteSample;
  /** Supply host elapsed time. Speed zero pauses. */
  advance(slot: number, seconds: number, speed?: number): AshfoxSpriteSample;
  /** Move silently, including backwards. */
  seek(slot: number, tick: number): AshfoxSpriteSample;
  /** Clear one slot. */
  stop(slot: number): void;
  dispose(): void;
}
