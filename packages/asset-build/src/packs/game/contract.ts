import type {
  compileImpactModule,
  CrowdBatMetadata,
  DirectoryFile,
  GAME_ASSETS_FORMAT,
  GAME_ASSETS_VERSION,
  GameMotionSet,
  GameSoundVariant,
  ModelArmorMeta,
  ModelColliderSet,
  ModelDamageStateMeta,
  ModelRigMeta,
  SpriteNineSlice,
  SpriteProduct,
} from '@ashfox/engine-core/exports/nonWorld';
import type {
  compileAmbienceSoundAssets,
  resolveWorldAmbience,
} from '@ashfox/engine-core/exports/regional';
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
        clips: readonly Readonly<{ name: string; clipId: string; durationSeconds: number }>[];
        colliders: ModelColliderSet;
        damageState?: ModelDamageStateMeta;
        block?: import('@ashfox/engine-core/exports/nonWorld').ModelBlock;
        states?: import('@ashfox/engine-core/exports/nonWorld').ModelStates;
        rig?: ModelRigMeta;
        armor?: ModelArmorMeta;
        crowd?: CrowdBatMetadata & Readonly<{ texture: string; meta: string }>;
      }>
    | Readonly<{
        kind: 'structure';
        colliders: ModelColliderSet;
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
        image?: string;
        width: number;
        height: number;
        pixelsPerUnit: number;
        filter?: 'nearest' | 'linear';
        /** Fixed margins for standalone images. Packed guides live on the frame. */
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
        markStartSeconds: number;
      }>
    | Readonly<{
        kind: 'world';
        /** The world's `current.json`, the one file of the entry; see `spec/gameManifest.ts`. */
        meta: string;
        coordinateSystem: 'gltf2';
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
  readonly resolveWorldAmbience: typeof resolveWorldAmbience;
  readonly compileAmbienceSoundAssets: typeof compileAmbienceSoundAssets;
}

export interface UiEntry {
  readonly files: readonly DirectoryFile[];
  readonly subConfigJson: string;
}
export type GameSpriteProduct = Pick<SpriteProduct, 'id' | 'frames' | 'clips'> & {
  readonly receipt: Pick<SpriteProduct['receipt'], 'width' | 'height'>;
};
export interface GamePackOptions {
  readonly stageAudio?: (file: Artifact) => Artifact;
  readonly sprites?: readonly GameSpriteProduct[];
  readonly fontSources?: ReadonlyMap<string, DirectoryFile>;
  readonly uiEntries?: ReadonlyMap<string, UiEntry>;
  readonly impacts?: ReturnType<typeof compileImpactModule>;
  /** What an error of one asset names it by, where its id alone does not say who asked for it. */
  readonly ownerOf?: (id: string) => string;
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
  readonly motions?: readonly GameMotionSet[];
  readonly impacts?: FileRecord;
  readonly uiTokens?: FileRecord;
  readonly spriteAtlas?: GameSpriteAtlasRecord;
  readonly assets: readonly RuntimeAsset[];
}
