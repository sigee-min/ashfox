import type { AshfoxUi } from './bitmap';
import type { FeedbackController } from '../../spec/gameplay/feedback';
import type { PoseOwner } from '../../language/poseBindings';
import type * as THREE from 'three';
import type {
  CueBoundary,
  LocalTravel,
  MotionPurpose,
  TimelineSemantic,
  TravelCurve,
} from '../../language/motion';
import type { AshfoxGltfLoaderLike } from './adapter';
import type {
  AshfoxSprite,
  AshfoxSpriteAtlas,
  AshfoxSpriteFilter,
  AshfoxNineSlice,
  AshfoxTextureLoaderLike,
} from './spriteTypes';
import type { AshfoxRegionalWorldHandle, AshfoxRegionalWorldLoadOptions } from './regionalTypes';
import type { AshfoxCameraTarget } from './worldTypes';
export type { AshfoxCameraTarget };
import type { AshfoxImpacts } from './impact';
import type { ImpactMatrix } from '../../spec/impact';
import type { GameAssetsWire, GameFileWire, GameSoundVariant } from '../../spec/gameManifest';
import type {
  GameCrowdClip,
  GameCrowdMeta,
  GameSolid,
  GameSpace,
  ModelBlock,
  ModelStates,
} from '../../spec/gameNested';
import type { LookQualityTier } from '../../spec/look';

export type AshfoxCueRecord = CueBoundary;

export type AshfoxActorLayer = string;

export type AshfoxCueAuthority = 'incoming';

export type AshfoxActorMotionPurpose = MotionPurpose;

export interface AshfoxReactionJoint {
  readonly joint: string;
  readonly sample: { readonly rotation: THREE.Quaternion; readonly position?: THREE.Vector3 };
  readonly reference?: { readonly rotation: THREE.Quaternion; readonly position?: THREE.Vector3 };
}

export interface AshfoxPlayOptions {
  readonly owner?: PoseOwner;
  readonly travel?:
    | { readonly mode: 'host'; readonly distanceMeters?: () => number }
    | {
        readonly mode: 'extract';
        readonly consume: (delta: LocalTravel) => void;
      };
  readonly layer?: AshfoxActorLayer;
  readonly mask?: readonly string[];
  readonly loop?: boolean;
  readonly timeScale?: number;
  readonly weight?: number;
  readonly transitionDuration?: number;
  readonly purpose?: AshfoxActorMotionPurpose;
  readonly phaseMatch?: boolean;
}

export interface AshfoxActorLayerState {
  readonly layer: AshfoxActorLayer;
  readonly clip: string | null;
  readonly outgoingClip: string | null;
  readonly time: number;
  readonly duration: number;
  readonly cycle: number;
  readonly loop: boolean;
  readonly timeScale: number;
  readonly weight: number;
  readonly effectiveWeight: number;
  readonly fadeElapsed: number;
  readonly fadeDuration: number;
  readonly cueAuthority: AshfoxCueAuthority;
  readonly travel?: TravelCurve;
}

export interface AshfoxCueEvent {
  readonly semantic: TimelineSemantic;
  readonly instance: string;
  readonly generation: number;
  readonly eventId: string;
  readonly cue?: Readonly<{
    clip: string;
    cycle: number;
    phase: number;
    edge: CueBoundary['edge'];
  }>;
  readonly reason?: 'seek' | 'interrupt';
  readonly foot?: string;
  readonly name: string;
  readonly kind: CueBoundary['kind'];
  readonly time: number;
  readonly layer: AshfoxActorLayer;
  readonly anchor?: string;
  readonly worldPosition: readonly [number, number, number];
  readonly worldQuaternion: readonly [number, number, number, number];
  readonly worldDirection: readonly [number, number, number];
  readonly data: Readonly<Record<string, string | number | boolean>>;
}

export type AshfoxCueCallback = (cue: AshfoxCueEvent) => void;

export type AshfoxCollider = GameSolid;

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
  readonly spaces?: readonly GameSpace[];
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
  readonly damageState?: AshfoxDamageStateMeta;
}

export type AshfoxSoundVariant = GameSoundVariant;

export type AshfoxCrowdClipMeta = GameCrowdClip;

export interface AshfoxCrowdMeta extends GameCrowdMeta {
  readonly texture: string;
  readonly meta?: string;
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
  readonly unitsPerMeter?: number;
  readonly image?: string;
  readonly vfxSpec?: string;
  readonly loop?: 'once' | 'loop';
  readonly durationSeconds?: number;
  readonly markStartSeconds?: number;
  readonly codec?: 'wav' | 'ogg';
  readonly variants?: readonly AshfoxSoundVariant[];
  readonly colliders?: AshfoxColliderSet;
  readonly damageState?: AshfoxDamageStateMeta;
  readonly states?: ModelStates;
  readonly block?: ModelBlock;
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
 * manifests and is never part of the `manifest.json` wire.
 */
export interface AshfoxManifest extends GameAssetsWire {
  readonly baseUrl?: string;
  readonly assets: readonly AshfoxManifestAsset[];
}

interface AshfoxVfxSpawnEvent {
  readonly id: string;
  readonly anchor?: string;
  readonly object: THREE.Object3D;
  readonly loop: boolean;
}

export interface AshfoxVfxSpawn {
  /** Posed blade sockets. Increment cut on a seek or discontinuous pose change. */
  readonly blade?: {
    readonly tip: THREE.Object3D;
    readonly heel: THREE.Object3D;
    readonly color: THREE.Color;
    cut: number;
  };
  /** World-space bounds of the solid box hit. Remove the object when the face is invalidated. */
  readonly receiver?: {
    readonly object: THREE.Object3D;
    readonly min: THREE.Vector3;
    readonly max: THREE.Vector3;
  };
  /** World captures the anchor origin immediately. Local follows the anchor until removal. */
  readonly attach: 'world' | 'local';
  /** Direction of +Y in the selected space. */
  readonly normal?: THREE.Vector3;
  /** Unsigned 32-bit variation seed. Rotation is in radians about the normal. */
  readonly seed?: number;
  readonly rotation?: number;
  readonly scale?: number;
  readonly intensity?: number;
  /** Cyclic hue offset in turns. */
  readonly hue?: number;
}

export interface AshfoxVfxHandle {
  readonly id: string;
  readonly object: THREE.Object3D;
  readonly loop: boolean;
  stop(): void;
}

export interface AshfoxRuntimeDiagnostic {
  readonly code:
    | 'vfx.unresolved'
    | 'vfx.timing'
    | 'vfx.load_failed'
    | 'vfx.depth_missing'
    | 'world.shadows_disabled';
  readonly message: string;
  readonly assetId?: string;
}

interface AshfoxSoundPlayEvent {
  /** Requested cue. */
  readonly id: string;
  /** Resolved pack entry. */
  readonly assetId: string;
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
  readonly soundOccluded?: (listener: THREE.Vector3, source: THREE.Vector3) => boolean;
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
  readonly quality?: LookQualityTier;
}

export interface AshfoxRuntimeStats {
  readonly templates: number;
  readonly sounds: {
    readonly created: number;
    readonly refused: number;
    readonly cooldown: number;
    readonly stolen: number;
    readonly failed: number;
    readonly active: number;
    readonly pooled: number;
  };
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
  /** Choose once from the requested action followed by these alternatives. */
  readonly variants?: readonly string[];
  readonly seed?: number;
  readonly travel?: AshfoxPlayOptions['travel'];
  readonly mask?: AshfoxPlayOptions['mask'];
  readonly requires?: readonly ('grip' | 'contacts' | 'masks')[];

  readonly loop?: boolean;
  readonly phase?: number;
  readonly speed?: number;
}

export type AshfoxEntityWorld = Pick<
  AshfoxRegionalWorldHandle,
  'bindDynamicEntity' | 'queryWetExposureAt' | 'impacts'
>;

export interface AshfoxCrowdOptions {
  /** Maximum simultaneously mounted individual players. */
  readonly individualCapacity?: number;
  readonly onCue?: (index: number, event: AshfoxCueEvent) => void;
  readonly world: AshfoxEntityWorld;
  readonly parent?: THREE.Object3D;
  readonly defaultClip?: string;
  readonly batBuffer?: ArrayBuffer | Uint16Array;
}

export interface AshfoxCrowdHandle {
  /** Mount a player at the current sample. The crowd retains ownership of the clock. */
  promote(
    index: number,
  ): Pick<
    AshfoxActor,
    'root' | 'getAnchor' | 'equip' | 'unequip' | 'getLayerState' | 'setAim' | 'setReaction'
  >;
  demote(index: number): boolean;
  remove(index: number): void;
  playback(index: number):
    | (Pick<AshfoxActorLayerState, 'clip' | 'cycle' | 'time' | 'timeScale'> & {
        readonly seed: number;
        readonly individual: boolean;
      })
    | undefined;
  readonly id: string;
  readonly root: THREE.Group;
  readonly meshes: readonly THREE.InstancedMesh[];
  readonly capacity: number;
  readonly count: number;
  /** Visible nonempty draw ranges under this root for one main pass, before camera culling. */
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
   * the same draw call; cut-out materials stay untinted. `(1, 1, 1)` restores the authored look.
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
  readonly world: AshfoxEntityWorld;
  readonly position?: readonly [number, number, number] | THREE.Vector3;
  readonly rotation?: readonly [number, number, number] | THREE.Euler;
  readonly parent?: THREE.Object3D;
}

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
  play(clipName: string, opts?: AshfoxPlayOptions): THREE.AnimationAction | null;
  /** Request support-hand IK when the equipped item and current grip window allow it. */
  setGrip(enabled: boolean): void;
  setAim(yaw: number, pitch: number, lookYaw?: number, lookPitch?: number): void;
  setReaction(channel: string, joints: readonly AshfoxReactionJoint[], weight?: number): void;
  setReactionWeight(channel: string, weight: number): void;
  setLayerWeight(layer: AshfoxActorLayer, weight: number, transitionDuration?: number): void;
  stopLayer(layer: AshfoxActorLayer, transitionDuration?: number): void;
  seekLayer(layer: AshfoxActorLayer, seconds: number): void;
  getLayerState(layer: AshfoxActorLayer): AshfoxActorLayerState;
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

export interface AshfoxStateHandle {
  readonly code: number;
  seek(code: number): boolean;
  change(code: number): boolean;
  update(seconds: number): void;
}

export interface AshfoxRuntime {
  readonly feedback: FeedbackController<THREE.Object3D, AshfoxActor, AshfoxEntityWorld, THREE.Box3>;
  bindStates(id: string, root: THREE.Object3D): Promise<AshfoxStateHandle>;
  spawn(id: string, opts: AshfoxSpawnOptions): Promise<AshfoxActor>;
  spawnInstanced(
    id: string,
    count: number,
    opts?: { readonly parent?: THREE.Object3D },
  ): Promise<AshfoxInstancedGroup>;
  createCrowd(id: string, maxCount: number, opts: AshfoxCrowdOptions): Promise<AshfoxCrowdHandle>;
  /** A world id of the manifest, or the URL of a world's `current.json`. */
  loadWorld(
    idOrUrl: string,
    opts?: AshfoxRegionalWorldLoadOptions,
  ): Promise<AshfoxRegionalWorldHandle>;
  spawnVfx(
    id: string,
    anchor: THREE.Object3D,
    spawn?: AshfoxVfxSpawn,
  ): Promise<AshfoxVfxHandle | null>;
  loadSprite(id: string): Promise<AshfoxSprite>;
  loadSpriteAtlas(signal?: AbortSignal): Promise<AshfoxSpriteAtlas>;
  /** Shared while loaded. Only an absent product resolves to undefined. */
  loadUi(): Promise<AshfoxUi | undefined>;
  unloadUi(): void;
  readonly impacts: Pick<
    AshfoxImpacts<AshfoxActor | AshfoxEntityWorld>,
    'advance' | 'release' | 'bindings' | 'onFootstep'
  >;
  readonly playImpact: AshfoxImpacts<AshfoxActor | AshfoxEntityWorld>['playImpact'];
  /** Fetch and validate the response table once for the current manifest. */
  loadImpacts(): Promise<ImpactMatrix>;
  update(dt: number, cameraOrPos?: AshfoxCameraTarget): void;
  getManifest(): Promise<AshfoxManifest>;
  getStats(): AshfoxRuntimeStats;
  enableHotReload(opts?: AshfoxHotReloadOptions): AshfoxHotReloadHandle;
  dispose(): void;
}
