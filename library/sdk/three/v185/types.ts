import type * as THREE from 'three';
import type { GLTF, GLTFParser, GLTFLoaderPlugin } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { AshfoxSprite, AshfoxSpriteAtlas, AshfoxSpriteFilter, AshfoxNineSlice, AshfoxTextureLoaderLike } from './spriteTypes';
import type { AshfoxWorldHandle, AshfoxWorldLoadOptions } from './worldTypes';
import type { GameAssetsWire, GameFileWire } from '../../spec/gameManifest';

type AshfoxCueKind = 'vfx' | 'sound' | 'event';

export interface AshfoxCueRecord {
  readonly kind: AshfoxCueKind;
  readonly time: number;
  readonly endTime?: number;
  readonly name: string;
  readonly anchor?: string;
  readonly payload?: Readonly<Record<string, string | number | boolean>>;
}

export interface AshfoxCueEvent {
  readonly name: string;
  readonly kind: AshfoxCueKind;
  readonly time: number;
  readonly anchor?: string;
  readonly worldPosition: readonly [number, number, number];
  readonly worldDirection: readonly [number, number, number];
  readonly data: Readonly<Record<string, string | number | boolean>>;
}

export type AshfoxCueCallback = (cue: AshfoxCueEvent) => void;

export type AshfoxCollider =
  | {
      readonly shape: 'capsule';
      readonly axis: 'y';
      readonly center: readonly [number, number, number];
      readonly radius: number;
      readonly height: number;
    }
  | {
      readonly shape: 'box';
      readonly center: readonly [number, number, number];
      readonly size: readonly [number, number, number];
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    };

type AshfoxHitZoneShape = 'box' | 'capsule' | 'sphere';
export type AshfoxDamageStateKind = 'intact' | 'damaged' | 'destroyed';

export interface AshfoxHitZone {
  readonly id: string;
  readonly bone: string;
  readonly shape: AshfoxHitZoneShape;
  readonly multiplier: number;
  readonly tag: string;
  readonly center: readonly [number, number, number];
  readonly localCenter: readonly [number, number, number];
  readonly size?: readonly [number, number, number];
  readonly min?: readonly [number, number, number];
  readonly max?: readonly [number, number, number];
  readonly radius?: number;
  readonly height?: number;
}

export interface AshfoxDamageStateMeta {
  readonly state: AshfoxDamageStateKind;
  readonly baseId?: string;
  readonly breakVfx?: string;
  readonly breakSound?: string;
  readonly variants?: Readonly<Record<string, string>>;
}

export interface AshfoxColliderSet {
  readonly profile: 'creature' | 'prop' | 'block';
  readonly aabb: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly colliders: readonly AshfoxCollider[];
  readonly hitzones?: readonly AshfoxHitZone[];
}

export interface AshfoxHookAnchor {
  readonly id: string;
  readonly schema: string;
  readonly position: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  readonly rotation: readonly [number, number, number];
  readonly bone?: string;
  readonly props: Readonly<Record<string, unknown>>;
}

export interface AshfoxHooksDoc {
  readonly schemaVersion: number;
  readonly assetId: string;
  readonly anchors: readonly AshfoxHookAnchor[];
  readonly colliders?: AshfoxColliderSet;
  readonly damageState?: AshfoxDamageStateMeta;
}

export interface AshfoxSoundVariant {
  readonly id: string;
  readonly file: string;
  readonly durationSeconds?: number;
  readonly sampleRate?: number;
  readonly channels?: number;
  readonly playback?: { readonly kind: string; readonly startFrame?: number; readonly endFrame?: number };
  readonly stream?: boolean;
  readonly codec?: 'wav' | 'ogg';
}

export interface AshfoxCrowdClipMeta {
  readonly id: number;
  readonly startRow: number;
  readonly frameCount: number;
  readonly durationSeconds: number;
  readonly loop: 'once' | 'loop' | 'hold_on_last_frame';
}

export interface AshfoxCrowdMeta {
  readonly texture: string;
  readonly meta?: string;
  readonly boneCount: number;
  readonly texelsPerBone: 3;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly format: 'rgba16f';
  readonly normalScale?: readonly [number, number, number];
  readonly clips: Readonly<Record<string, AshfoxCrowdClipMeta>>;
}

export interface AshfoxRigMeta {
  readonly contract: string;
  readonly slots: readonly string[];
}

export interface AshfoxArmorMeta {
  readonly rig: string;
  readonly slot: string;
  readonly clearanceU: number;
  readonly setId?: string;
}

export interface AshfoxManifestAsset {
  readonly id: string;
  readonly kind: 'model' | 'structure' | 'sprite' | 'sound' | 'vfx' | 'world';
  readonly files: readonly GameFileWire[];
  readonly meta?: string;
  readonly model?: string;
  readonly image?: string;
  readonly vfxSpec?: string;
  readonly loop?: 'once' | 'loop';
  readonly durationSeconds?: number;
  readonly codec?: 'wav' | 'ogg';
  readonly variants?: readonly AshfoxSoundVariant[];
  readonly colliders?: AshfoxColliderSet;
  readonly damageState?: AshfoxDamageStateMeta;
  readonly rig?: AshfoxRigMeta;
  readonly armor?: AshfoxArmorMeta;
  readonly crowd?: AshfoxCrowdMeta;
  readonly width?: number;
  readonly height?: number;
  readonly pixelsPerUnit?: number;
  readonly filter?: AshfoxSpriteFilter;
  readonly nineSlice?: AshfoxNineSlice;
}

/**
 * Typed SDK view of a game asset manifest validated by `readGameAssetsManifest`
 * (`spec/gameManifest.ts`). `baseUrl` is a host-only option for caller-supplied
 * manifests and is never part of the `assets.json` wire.
 */
export interface AshfoxManifest extends GameAssetsWire {
  readonly baseUrl?: string;
  readonly assets: readonly AshfoxManifestAsset[];
}

export interface AshfoxGltfLoaderLike {
  loadAsync(url: string): Promise<GLTF>;
  setMeshoptDecoder?(decoder: unknown): unknown;
  register?(plugin: (parser: GLTFParser) => GLTFLoaderPlugin): unknown;
}

interface AshfoxVfxSpawnEvent {
  readonly id: string;
  readonly anchor?: string;
  readonly object: THREE.Object3D;
  readonly loop: boolean;
}

export interface AshfoxVfxHandle {
  readonly id: string;
  readonly object: THREE.Object3D;
  readonly loop: boolean;
  stop(): void;
}

export interface AshfoxRuntimeDiagnostic {
  readonly code: 'vfx.unresolved' | 'vfx.timing' | 'vfx.load_failed';
  readonly message: string;
  readonly assetId?: string;
}

interface AshfoxSoundPlayEvent {
  readonly id: string;
  readonly variant: AshfoxSoundVariant;
  readonly loopStart: number;
  readonly loopEnd: number;
  readonly loop: boolean;
  readonly object: THREE.Object3D;
}

export interface AshfoxRuntimeOptions {
  readonly scene: THREE.Scene;
  readonly renderer?: THREE.WebGLRenderer;
  readonly camera?: THREE.Camera;
  readonly audioListener?: THREE.AudioListener;
  readonly manifestUrl?: string;
  readonly manifest?: AshfoxManifest;
  readonly loader?: AshfoxGltfLoaderLike;
  readonly fetchFn?: typeof fetch;
  readonly decodeAudio?: (buf: ArrayBuffer) => Promise<AudioBuffer>;
  readonly onVfxSpawn?: (ev: AshfoxVfxSpawnEvent) => void;
  readonly onSoundPlay?: (ev: AshfoxSoundPlayEvent) => void;
  readonly onDiagnostic?: (diagnostic: AshfoxRuntimeDiagnostic) => void;
  readonly createMediaElement?: (url: string) => HTMLMediaElement;
  readonly textureLoader?: AshfoxTextureLoaderLike;
}

export interface AshfoxRuntimeStats {
  readonly templates: number;
  readonly sounds: { readonly created: number; readonly active: number; readonly pooled: number };
  readonly vfx: { readonly active: number; readonly pooled: number };
}

export interface AshfoxInstancedGroup {
  readonly id: string;
  readonly root: THREE.Group;
  readonly meshes: readonly THREE.InstancedMesh[];
  readonly count: number;
  readonly drawCalls: number;
  setMatrix(index: number, matrix: THREE.Matrix4): void;
  setTransform(
    index: number,
    position: readonly [number, number, number],
    rotation?: readonly [number, number, number],
    scale?: readonly [number, number, number],
  ): void;
  commit(): void;
  dispose(): void;
}

interface AshfoxCrowdPlayOptions {
  readonly loop?: boolean;
  readonly phase?: number;
  readonly speed?: number;
}

export interface AshfoxCrowdOptions {
  readonly parent?: THREE.Object3D;
  readonly defaultClip?: string;
  readonly batBuffer?: ArrayBuffer | Uint16Array;
}

export interface AshfoxCrowdHandle {
  readonly id: string;
  readonly root: THREE.Group;
  readonly meshes: readonly THREE.InstancedMesh[];
  readonly capacity: number;
  readonly count: number;
  readonly drawCalls: number;
  readonly clipNames: readonly string[];
  setMatrix(index: number, matrix: THREE.Matrix4): void;
  setTransform(
    index: number,
    position: readonly [number, number, number],
    rotation?: readonly [number, number, number],
    scale?: readonly [number, number, number],
  ): void;
  play(index: number, clipName: string, opts?: AshfoxCrowdPlayOptions): boolean;
  /**
   * Subtle per-instance tint multiplier (linear RGB, each channel clamped to 0.72..1) applied in
   * the same draw call; cut-out face decals stay untinted. `(1, 1, 1)` restores the authored look.
   */
  setInstanceColor(index: number, r: number, g: number, b: number): void;
  setCount(count: number): void;
  update(dt: number): void;
  commit(): void;
  dispose(): void;
}

export type AshfoxActorLifecycleState = 'alive' | 'dying' | 'dead' | 'despawning' | 'disposed';

export interface AshfoxDeathOptions {
  readonly holdSeconds?: number;
  readonly fadeSeconds?: number;
  readonly sinkMeters?: number;
  readonly autoDispose?: boolean;
  readonly onDespawn?: () => void;
}

export interface AshfoxSpawnOptions {
  readonly position?: readonly [number, number, number] | THREE.Vector3;
  readonly rotation?: readonly [number, number, number] | THREE.Euler;
  readonly parent?: THREE.Object3D;
}

export type AshfoxCameraTarget = THREE.Object3D | THREE.Vector3 | readonly [number, number, number];

export interface AshfoxActor {
  readonly id: string;
  readonly root: THREE.Object3D;
  readonly anchors: Readonly<Record<string, THREE.Object3D>>;
  readonly rig?: AshfoxRigMeta;
  readonly armor?: AshfoxArmorMeta;
  readonly colliders?: AshfoxColliderSet;
  readonly hooks?: AshfoxHooksDoc;
  readonly lod?: THREE.LOD;
  readonly damageState: AshfoxDamageStateKind;
  readonly lifecycleState: AshfoxActorLifecycleState;
  readonly isDead: boolean;
  getAnchor(id: string): THREE.Object3D | undefined;
  getHitZone(collider: unknown): AshfoxHitZone | undefined;
  setDamageState(state: AshfoxDamageStateKind): Promise<void>;
  equip(socket: string, assetId: string | null): Promise<AshfoxActor | null>;
  equipArmorSet(
    pieces: Readonly<Record<string, string | null>>,
  ): Promise<Readonly<Record<string, AshfoxActor | null>>>;
  unequip(socket: string): void;
  unequipAllArmor(): void;
  getEquippedArmor(): Readonly<Record<string, string>>;
  play(
    clipName: string,
    opts?: { readonly loop?: boolean; readonly timeScale?: number },
  ): THREE.AnimationAction | null;
  die(clipName?: string, opts?: AshfoxDeathOptions): THREE.AnimationAction | null;
  stop(): void;
  update(dt: number, cameraOrPos?: AshfoxCameraTarget): void;
  onCue(name: string, cb: AshfoxCueCallback): () => void;
  dispose(): void;
}

export interface AshfoxAssetUpdateEvent {
  readonly type: 'asset_updated';
  readonly assetId: string;
  readonly kind: string;
  readonly url: string;
  readonly hash: string;
  readonly timestamp: number;
}

export interface AshfoxHotReloadOptions {
  readonly devServerUrl?: string;
  readonly onAssetUpdated?: (event: AshfoxAssetUpdateEvent) => void;
  readonly onError?: (error: unknown) => void;
  readonly EventSourceCtor?: typeof EventSource;
  readonly pollIntervalMs?: number;
}

export interface AshfoxHotReloadHandle {
  readonly close: () => void;
  readonly refresh: () => Promise<AshfoxAssetUpdateEvent | null>;
}

export interface AshfoxRuntime {
  spawn(id: string, opts?: AshfoxSpawnOptions): Promise<AshfoxActor>;
  spawnInstanced(
    id: string,
    count: number,
    opts?: { readonly parent?: THREE.Object3D },
  ): Promise<AshfoxInstancedGroup>;
  createCrowd(id: string, maxCount: number, opts?: AshfoxCrowdOptions): Promise<AshfoxCrowdHandle>;
  loadWorld(idOrUrl: string, opts?: AshfoxWorldLoadOptions): Promise<AshfoxWorldHandle>;
  spawnVfx(id: string, anchor: THREE.Object3D): Promise<AshfoxVfxHandle | null>;
  loadSprite(id: string): Promise<AshfoxSprite>;
  loadSpriteAtlas(): Promise<AshfoxSpriteAtlas>;
  update(dt: number, cameraOrPos?: AshfoxCameraTarget): void;
  getManifest(): Promise<AshfoxManifest>;
  getStats(): AshfoxRuntimeStats;
  enableHotReload(opts?: AshfoxHotReloadOptions): AshfoxHotReloadHandle;
  dispose(): void;
}
