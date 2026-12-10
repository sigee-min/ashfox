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
export interface PrepareOptions {
  readonly settings?: AshfoxSettingsOverride;
  readonly spriteAudit?: boolean;
  readonly previewView?: string;
}
export interface WorldViewPrepared {
  readonly world: WorldProduct;
  readonly bundle?: WorldGltfBundle;
  readonly sourcePath: string;
  /** Workspace the world's imported structures and resident models resolve their imports in. */
  readonly workspace: DirectoryWorkspace;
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
  readonly sprite?: {
    readonly profile: SpriteProfile;
    readonly png: Uint8Array;
    readonly rgba: Uint8Array;
    readonly audit?: ReturnType<typeof evaluateSpriteQuality>;
    readonly stages: Readonly<Record<'silhouette' | 'shade' | 'grain', Uint8Array>>;
    readonly receipt: SpriteProduct['receipt'];
    readonly evidence: SpriteProduct['evidence'];
  };
}
export interface Media {
  readonly mime: string;
  readonly bytes: Uint8Array;
}
