import type * as THREE from 'three';
import type { SpriteNineSlice } from '../../spec/gameManifest';
import type {
  SpriteAtlasClip,
  SpriteAtlasWire,
  SpritePoint,
  SpriteInput,
  SpriteRect,
  SpriteState,
  resolveSpriteInput,
} from '../../spec/spriteAtlas';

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
  createScreen(capacity: number): AshfoxSpriteScreen;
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

/** Logical pixels from the viewport top left. Scale multiplies origin, size and clip. */
export interface AshfoxSpritePlacement extends SpriteRect {
  readonly scale?: number;
  readonly clip?: SpriteRect;
}

export interface AshfoxSpriteControl {
  /** Absolute device pixels, before clipping. */
  readonly content: SpriteRect;
  hit(x: number, y: number): boolean;
  /** Full host snapshot. Defaults to enabled with all flags clear and value zero.
   * Forward lost capture, pointer cancellation and blur as cancel. */
  input(
    flags: Partial<SpriteInput>,
    edge?: Parameters<typeof resolveSpriteInput>[2],
  ): ReturnType<typeof resolveSpriteInput>;
  place(box: AshfoxSpritePlacement): void;
  /** Cancel capture and suspend until placed again. */
  hide(): void;
  frame(state: SpriteState): string | undefined;
  seek(state: SpriteState, tick: number): void;
  /** Visual markers only. Use input().action for gameplay. */
  onMarker?: (state: SpriteState, name: string) => void;
}

/** Render in a HUD pass. Higher slots paint last. No timers or input listeners. */
export interface AshfoxSpriteScreen {
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  /** One slot, at native logical size. Counts are whole rail pixels. */
  gauge(
    slot: number,
    sprite: string,
    box: AshfoxSpritePlacement,
  ): {
    readonly live: number;
    readonly trail: number;
    update(value: number, maximum: number, warning?: boolean, reducedMotion?: boolean): void;
    place(box: AshfoxSpritePlacement): void;
  };
  /** Bind a sprite owner or display a single packed frame. */
  put(slot: number, sprite: string, box: AshfoxSpritePlacement): AshfoxSpriteControl;
  advance(seconds: number, speed?: number): void;
  remove(slot: number): void;
  dispose(): void;
}
