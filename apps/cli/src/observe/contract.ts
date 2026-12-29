import { BuildFailure, type FailureDiagnostic, type Snapshot } from '@ashfox/asset-build';
import type {
  AssetDeclarations,
  AssetProject,
  AshfoxSettingsOverride,
  ProjectDocument,
  DirectoryProduct,
  DirectoryFile,
  SpriteProfile,
  SpriteProduct,
  evaluateSpriteQuality,
} from '@ashfox/engine-core';
import type { ModelEquipmentInput } from '@ashfox/render-core';
export interface SourceInput {
  readonly file?: string;
  readonly source?: string;
  readonly name?: string;
  readonly libraries?: unknown;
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

      readonly audit: SpriteAudit;
    }
  | { readonly kind: 'dev'; readonly png: Uint8Array; readonly audit: SpriteAudit }
  | {
      readonly kind: 'stage';
      readonly stage: 'final';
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
  /** The published generation by path: `current.json` and what it names. */
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly facts: import('@ashfox/engine-core/exports/regional').RegionalFacts;
}
export interface Prepared {
  readonly config: Snapshot['config'];
  readonly kind: 'model' | 'sprite' | 'sound' | 'structure' | 'vfx' | 'world';
  readonly revision: string;
  readonly declarations: AssetDeclarations;
  readonly products?: readonly {
    readonly kind: string;
    readonly entry: DirectoryProduct['entry'];
  }[];
  readonly files: readonly DirectoryFile[];
  /** What the plan of a world tells its author. */
  readonly warnings?: readonly FailureDiagnostic[];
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

export const assertObservationActive = (signal: AbortSignal): void => {
  if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
};
