import { EXPORT_BUNDLE_SCHEMA_VERSION as CURRENT_EXPORT_BUNDLE_SCHEMA_VERSION } from '@ashfox/internal-contracts';

import type { BlobRef, ProjectId, Revision } from '../model';
import type { ExportTargetId } from '../model/exportFormat';
import type { AssetBuildIdentity } from '../project/asset';
import type { InvariantFinding } from '../validation/contract';

export const EXPORT_BUNDLE_SCHEMA_VERSION = CURRENT_EXPORT_BUNDLE_SCHEMA_VERSION;

export type { ExportTargetId };

export type ExportFileRole =
  'model' | 'blockstate' | 'geometry' | 'animation' | 'texture' | 'buffer' | 'manifest';

export interface JsonExportFile {
  readonly kind: 'json';
  readonly role: ExportFileRole;
  readonly path: string;
  readonly contentType: 'application/json' | 'model/gltf+json';
  readonly text: string;
}

export interface BlobCopyExportFile {
  readonly kind: 'blob-copy';
  readonly role: 'texture';
  readonly path: string;
  readonly contentType: string;
  readonly source: Readonly<BlobRef>;
}

export interface BinaryExportFile {
  readonly kind: 'binary';
  readonly role: 'model' | 'buffer' | 'texture';
  readonly path: string;
  readonly contentType: 'application/octet-stream' | 'model/gltf-binary' | 'image/png';
  /** The published descriptor is frozen; the owned byte array itself is mutable. */
  readonly data: Uint8Array;
}

export type ExportFile = JsonExportFile | BlobCopyExportFile | BinaryExportFile;

export interface ExportAdaptation {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly clipId?: string;
  readonly channelId?: string;
  readonly triggerId?: string;
  readonly keyframeId?: string;
}

export interface ExportAdaptationReceipt {
  readonly omitted: readonly ExportAdaptation[];
  readonly converted: readonly ExportAdaptation[];
}

export interface ExportBundle {
  readonly schemaVersion: typeof EXPORT_BUNDLE_SCHEMA_VERSION;
  readonly projectId: ProjectId;
  readonly revision: Revision;
  readonly target: {
    readonly id: ExportTargetId;
    readonly version: string;
  };
  readonly rootPath: string;
  readonly entrypoints: readonly string[];
  readonly files: readonly ExportFile[];
  /** Exact workspace/build and emitted-file lineage. */
  readonly lineage: Readonly<{
    readonly policy: 'ashfox-export-lineage';
    /** Compiler-resolved target identity. This is the artifact authority. */
    readonly target: Readonly<{
      readonly id: ExportTargetId;
      readonly version: string;
    }>;
    readonly projectId: ProjectId;
    readonly revision: Revision;
    readonly rootPath: string;
    readonly entrypoints: readonly string[];
    readonly packageName: AssetBuildIdentity['packageName'];
    readonly entryName: AssetBuildIdentity['entryName'];
    readonly entryPath: AssetBuildIdentity['path'];
    readonly workspaceHash: AssetBuildIdentity['workspaceHash'];
    readonly closureHash: AssetBuildIdentity['closureHash'];
    readonly buildKey: AssetBuildIdentity['buildKey'];
    readonly compilerFingerprint: AssetBuildIdentity['compilerFingerprint'];
    readonly productHash: AssetBuildIdentity['productHash'];
    readonly textures: readonly Readonly<{
      readonly id: string;
      readonly path: string | null;
      readonly coverageIds: readonly string[];
      readonly embeddedImageIndex: number | null;
      readonly embeddedSha256: string | null;
      readonly pngSha256: string | null;
      readonly byteLength: number | null;
    }>[];
    readonly files: readonly Readonly<{
      readonly kind: ExportFile['kind'];
      readonly role: ExportFileRole;
      readonly path: string;
      readonly contentType: string;
      readonly sha256: string | null;
      readonly byteLength: number | null;
    }>[];
  }>;
  readonly findings: readonly Readonly<InvariantFinding>[];
  readonly adaptations: ExportAdaptationReceipt;
}

export interface ResolvedBlob {
  bytes: Uint8Array;
  contentType: string;
}

export type BlobResolver = (source: BlobRef) => Promise<ResolvedBlob | null>;

type BlobResolutionErrorCode =
  | 'blob.not_found'
  | 'blob.read_failed'
  | 'blob.invalid_bytes'
  | 'blob.content_type_mismatch'
  | 'blob.byte_length_mismatch'
  | 'blob.byte_limit_exceeded'
  | 'blob.content_hash_mismatch';

export class ExportMaterializationRequiredError extends Error {
  readonly code = 'export.blob_resolution_required' as const;

  constructor(message: string) {
    super(message);
    this.name = 'ExportMaterializationRequiredError';
  }
}

export class BlobResolutionError extends Error {
  readonly code: BlobResolutionErrorCode;
  readonly assetId: string;
  readonly source: BlobRef;

  constructor(code: BlobResolutionErrorCode, assetId: string, source: BlobRef, message: string) {
    super(message);
    this.name = 'BlobResolutionError';
    this.code = code;
    this.assetId = assetId;
    this.source = source;
  }
}

export class ProjectExportError extends Error {
  readonly findings: readonly InvariantFinding[];

  constructor(message: string, findings: readonly InvariantFinding[]) {
    const first = findings.find((finding) => finding.severity === 'error') ?? findings[0];
    super(first ? `${message} ${first.path}: ${first.message}` : message);
    this.name = 'ProjectExportError';
    this.findings = findings;
  }
}
