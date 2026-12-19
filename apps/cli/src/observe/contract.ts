import type { Snapshot } from '@ashfox/asset-build';
import type {
  AssetDeclarations,
  AssetProject,
  AshfoxSettingsOverride,
  ProjectDocument,
  DirectoryProduct,
  DirectoryFile,
  DirectoryWorkspace,
  SpriteProfile,
  SpriteProduct,
  WorldGltfBundle,
  WorldProduct,
  evaluateSpriteQuality,
} from '@ashfox/engine-core';
import type { ModelEquipmentInput } from '@ashfox/render-core';
export interface SourceInput {
  readonly file?: string;
  readonly source?: string;
  readonly name?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly equipment?: Readonly<Record<string, string>>;
}
export type PrepareOptions = { readonly settings?: AshfoxSettingsOverride } & (
  | { readonly spriteAudit: true; readonly previewViews?: never; readonly devView?: never }
  | {
      readonly previewViews: readonly [string, ...string[]];
      readonly controls?: import('@ashfox/render-core/observation/contract').RenderControls;
      readonly warmupChannel?: string;
      readonly spriteAudit?: never;
      readonly devView?: never;
    }
  | { readonly devView: true; readonly spriteAudit?: never; readonly previewViews?: never }
);

export type ObservationAction =
  | { readonly kind: 'prepare'; readonly options?: PrepareOptions }
  | { readonly kind: 'check'; readonly settings?: AshfoxSettingsOverride };

export interface ObservationJob {
  readonly snapshot: Snapshot;
  readonly action: ObservationAction;
}

export interface ObservationCheckResult {
  readonly value: unknown;
  readonly warnings: readonly unknown[];
}

type SpriteAudit = ReturnType<typeof evaluateSpriteQuality>;
type SpritePrepared =
  | {
      readonly kind: 'evidence';
      readonly receipt: SpriteProduct['receipt'];
      readonly evidence: SpriteProduct['evidence'];
      readonly audit: SpriteAudit;
    }
  | { readonly kind: 'dev'; readonly png: Uint8Array; readonly audit: SpriteAudit }
  | {
      readonly kind: 'stage';
      readonly stage: 'final' | keyof SpriteProduct['stages'];
      readonly png: Uint8Array;
    }
  | {
      readonly kind: 'inspect-sheet';
      readonly profile: SpriteProfile;
      readonly width: number;
      readonly height: number;
      readonly rgba: Uint8Array;
      readonly audit: SpriteAudit;
    };
export type PreviewIndex = ReadonlyMap<string, AssetDeclarations['previews'][number]>;
interface WorldViewPrepared {
  readonly selections: ReadonlyMap<
    string,
    {
      readonly view: import('@ashfox/render-core/observation/contract').ViewOptions;
      readonly gif: boolean;
    }
  >;
  readonly world: WorldProduct;
  readonly bundles: ReadonlyMap<string, WorldGltfBundle>;
  readonly sourcePath: string;
  /** Workspace the world's imported structures and resident models resolve their imports in. */
  readonly workspace: DirectoryWorkspace;
  /** Resolved workspace and caller settings overrides for world sidecar compilation. */
  readonly settings?: AshfoxSettingsOverride;
}
export interface Prepared {
  readonly kind: 'model' | 'sprite' | 'sound' | 'structure' | 'vfx' | 'world';
  readonly revision: string;
  readonly declarations: AssetDeclarations;
  readonly products?: readonly {
    readonly kind: string;
    readonly entry: DirectoryProduct['entry'];
  }[];
  readonly files: readonly DirectoryFile[];
  readonly product?: DirectoryProduct;
  readonly worldView?: WorldViewPrepared;
  readonly project?: AssetProject;
  readonly document?: ProjectDocument;
  readonly equipment?: Readonly<Record<string, ModelEquipmentInput>>;
  readonly sprite?: SpritePrepared;
}
export interface Media {
  readonly mime: string;
  readonly bytes: Uint8Array;
}
