import type {
  CrowdBatClipMeta,
  DirectoryFile,
  GAME_ASSETS_FORMAT,
  GAME_ASSETS_VERSION,
  GameSoundVariant,
  ModelArmorMeta,
  ModelColliderSet,
  ModelDamageStateMeta,
  ModelRigMeta,
  SpriteNineSlice,
} from '@ashfox/engine-core/exports/nonWorld';
import type {
  WorldAmbienceWire,
  compileAmbienceSoundAssets,
  resolveWorldAmbience,
} from '@ashfox/engine-core';
import type { Artifact, FileRecord } from '../../bundle/contract';
interface RuntimeAssetBase {
  readonly id: string;
  readonly files: readonly FileRecord[];
}
export type RuntimeAsset = RuntimeAssetBase &
  (
    | Readonly<{
        kind: 'model';
        model: string;
        coordinateSystem: 'gltf2';
        unitsPerMeter: number;
        requiredExtensions: readonly string[];
        clips: readonly Readonly<{ name: string; durationSeconds: number }>[];
        colliders?: ModelColliderSet;
        damageState?: ModelDamageStateMeta;
        rig?: ModelRigMeta;
        armor?: ModelArmorMeta;
        crowd?: Readonly<{
          texture: string;
          meta: string;
          boneCount: number;
          texelsPerBone: 3;
          width: number;
          height: number;
          fps: number;
          format: 'rgba16f';
          normalScale?: readonly [number, number, number];
          clips: Readonly<Record<string, CrowdBatClipMeta>>;
        }>;
      }>
    | Readonly<{
        kind: 'structure';
        model: string;
        meta: string;
        coordinateSystem: 'gltf2';
        unitsPerBlock: 1;
        requiredExtensions: readonly string[];
        size: readonly [number, number, number];
        zoneCount: number;
        lightCount: number;
        interactableCount: number;
      }>
    | Readonly<{
        kind: 'sprite';
        image: string;
        width: number;
        height: number;
        pixelsPerUnit: number;
        filter: 'nearest' | 'linear';
        /** 9-slice margins in texels, present exactly when the sprite is `ui_9slice`. */
        nineSlice?: SpriteNineSlice;
      }>
    | Readonly<{
        kind: 'vfx';
        model: string;
        vfxSpec: string;
        coordinateSystem: 'gltf2';
        requiredExtensions: readonly string[];
        /** Copied from the compiled `.vfx.json`: `loop` stays alive until stopped, `once` retires at durationSeconds. */
        loop: 'once' | 'loop';
        durationSeconds: number;
      }>
    | Readonly<{
        kind: 'world';
        /** The `.world.json`; every other file of the entry is a sidecar it references relative to its directory. */
        meta: string;
        coordinateSystem: 'gltf2';
        size: number;
        chunkSize: number;
        chunkCount: number;
      }>
    | Readonly<{
        kind: 'sound';
        codec: 'wav' | 'ogg';
        variants: readonly GameSoundVariant[];
      }>
  );
export interface GameGlbStageResult {
  readonly files: readonly Artifact[];
  readonly sharedTextures: readonly Artifact[];
}

export type GameGlbStageTransform = (
  files: readonly Artifact[],
  propGlbPaths: ReadonlySet<string>,
  deduplicate: boolean,
  packAtlases: boolean,
) => GameGlbStageResult;

export interface WorldAmbienceAdapter {
  readonly readManifestAmbience: (manifest: unknown) => WorldAmbienceWire | undefined;
  readonly resolveWorldAmbience: typeof resolveWorldAmbience;
  readonly compileAmbienceSoundAssets: typeof compileAmbienceSoundAssets;
}

export interface GamePackOptions {
  readonly deduplicateTextures?: boolean;
  readonly packAtlases?: boolean;
  readonly transformGlbs?: GameGlbStageTransform;
  /** Effective source closure used to compile the packed worlds. Required when they reference ambience sounds. */
  readonly ambienceSources?: ReadonlyMap<string, DirectoryFile>;
  readonly worldAmbience?: WorldAmbienceAdapter;
}
interface GameSpriteAtlasRecord {
  readonly image: FileRecord;
  readonly manifest: FileRecord;
}
export interface GameAssetManifest {
  readonly format: typeof GAME_ASSETS_FORMAT;
  readonly version: typeof GAME_ASSETS_VERSION;
  readonly sharedTextures?: readonly FileRecord[];
  readonly spriteAtlas?: GameSpriteAtlasRecord;
  readonly assets: readonly RuntimeAsset[];
}
