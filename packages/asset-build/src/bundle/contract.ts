import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import type { SoundProduct } from '@ashfox/audio-core';
import type {
  DirectoryFile,
  DirectoryWorkspace,
  GeneratedSdkFile,
  GlbPerformanceMetrics,
  SourceLocation,
  SpriteProfile,
} from '@ashfox/engine-core/exports/nonWorld';
import type { BUNDLE_CATALOG, BUNDLE_RECEIPT } from './receipt';
export interface Snapshot {
  readonly input: string;
  readonly root: string;
  readonly configuration: string;
  readonly config: DirectoryWorkspace;
  readonly files: readonly DirectoryFile[];
  readonly hash: string;
  /** Source identity that owns the output directories (standalone entry path); absent for workspaces. */
  readonly outputSource?: string;
}
export interface Artifact {
  readonly path: string;
  readonly bytes: Uint8Array;
}
export interface FileRecord {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
}
export interface MetadataByKind {
  readonly pack:
    | {
        readonly resourceRoot: 'game-assets';
        readonly manifest: 'manifest.json';
        readonly archive: string | null;
      }
    | {
        readonly minecraftVersion: string;
        readonly resourceRoot: 'resource-pack';
        readonly archive: string | null;
      };
  readonly sprite: {
    readonly width: number;
    readonly height: number;
    readonly profile: SpriteProfile;
  };
  readonly structure: {
    readonly size: readonly [number, number, number];
    readonly blockCount: number;
    readonly interiorCells: number;
    readonly zoneCount: number;
    readonly lightCount: number;
    readonly interactableCount: number;
    readonly performance?: GlbPerformanceMetrics;
  };
  readonly model: {
    readonly clips: readonly {
      readonly name: string;
      readonly clipId: string;
      readonly durationSeconds: number;
    }[];
    readonly performance?: GlbPerformanceMetrics;
  };
  readonly vfx: {
    readonly durationSeconds: number;
    readonly fps: number;
    readonly drawCalls: number;
    readonly triangles: number;
    readonly particleCount: number;
  };
  /** What holds for a world is in the index and the scene of its generation. */
  readonly world: Readonly<Record<string, never>>;
  readonly sound: {
    readonly variants: readonly {
      readonly id: string;
      readonly frames: number;
      readonly sampleRate: number;
      readonly channels: 1 | 2;
      readonly playback: SoundProduct['playback'];
      readonly peak: number;
      readonly rms: number;
      readonly dc: number;
      readonly seamDelta: number;
      readonly maxAdjacentDelta: number;
    }[];
  };
}

type AssetKind = keyof MetadataByKind;

export type CatalogMetadata<K extends AssetKind = AssetKind> = {
  readonly [P in K]: {
    readonly kind: P;
    readonly metadata: MetadataByKind[P];
  };
}[K];

export type CatalogAsset<K extends AssetKind = AssetKind> = CatalogMetadata<K> &
  CatalogAssetIdentity;

interface CatalogAssetIdentity {
  readonly id: string;
  readonly directory: string;
  readonly files: readonly FileRecord[];
}
export interface Catalog {
  readonly format: typeof BUNDLE_CATALOG.format;
  readonly version: typeof BUNDLE_CATALOG.version;
  readonly assets: readonly CatalogAsset[];
}
export interface Receipt {
  readonly format: typeof BUNDLE_RECEIPT.format;
  readonly version: typeof BUNDLE_RECEIPT.version;
  readonly sourceHash: string;
  readonly requestKey: string;
  readonly toolchain: string;
  readonly catalogHash: string;
  readonly files: readonly FileRecord[];
}
export interface DiskCacheContext {
  readonly enabled: boolean;
  readonly directory: string;
  /** When this build began, in milliseconds; entries used since are never evicted by it. */
  readonly since: number;
  readonly fingerprint: string;
}

export interface CompiledBundle {
  readonly receipt: Receipt;
  readonly catalog: Catalog;
  readonly artifacts: readonly Artifact[];
  readonly bundleHash: string;
  readonly sdk?: readonly (Omit<GeneratedSdkFile, 'content'> & {
    readonly content: string | Uint8Array;
  })[];
  readonly warnings?: readonly FailureDiagnostic[];
}
export interface FailureDiagnostic extends DiagnosticDetails {
  readonly severity?: 'error' | 'warning';
  readonly code: string;
  readonly file?: string;
  readonly message: string;
  readonly hint?: string;
  readonly location?: SourceLocation;
}

export class BuildFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
    readonly diagnostics?: readonly FailureDiagnostic[],
    readonly hint?: string,
  ) {
    super(message);
  }
}

export interface LoopAudioMetadata {
  readonly startSample: number;
  readonly lengthSamples: number;
}

export interface PackEncoder {
  readonly fingerprint: string;
  readonly encode: (wav: Uint8Array, loop?: LoopAudioMetadata) => Promise<Uint8Array>;
}
