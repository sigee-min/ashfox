import type { ResolvedCamera } from '../../../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../../../packages/library/sdk/spec/look';
import type { HooksDocument } from '../../../../hooks/contract';
import type { ModelCompileProduct } from '../../../../compiler/directory/models';
import type { AssetId, ProjectDocument, TextureAsset } from '../../../../model';
import type { RigSocketAuthoringTelemetry } from '../../../../model/telemetry';
import {
  BlobResolutionError,
  ExportMaterializationRequiredError,
  type BlobResolver,
  type ResolvedBlob,
} from '../../../contract';
import { compareText } from '@ashfox/internal-contracts';
import {
  verifiedResolvedBlobs,
  resolvedAuthorityKey,
  validateResolvedTexture,
  MAX_TEXTURE_BYTES,
  type TextureByteBudget,
} from './textureValidation';

export interface GltfExportMetadata {
  readonly hooks?: HooksDocument;
  readonly camera?: ResolvedCamera;
  readonly look?: ResolvedLook;
  readonly rigContract?: string;
  readonly rigSockets?: readonly RigSocketAuthoringTelemetry[];
}

/** A compiled product supplies its metadata as one authority, never an override. */
export type GltfResolvedExportOptions = {
  readonly resolveBlob: BlobResolver;
  readonly includeLods?: boolean;
  readonly actions?: Readonly<Record<string, string>>;
  readonly regionalTargets?: import('../../../../../../../packages/library/sdk/spec/regionalIndex').RegionalTarget[];
  readonly preservePartNodes?: boolean;
} & (
  | (GltfExportMetadata & { readonly compiledModel?: never })
  | ({
      readonly compiledModel: ModelCompileProduct;
    } & { readonly [K in keyof GltfExportMetadata]?: never })
);
/** Detached snapshot bytes one GLB export may hold across all of its textures. */
const MAX_EXPORT_TEXTURE_BYTES = 256 * 1024 * 1024;

export const orderedTextures = (document: ProjectDocument): TextureAsset[] =>
  Object.values(document.textures).sort((left, right) => compareText(left.id, right.id));

export const requireResolvedTexture = (
  texture: TextureAsset,
  resolvedTextures: ReadonlyMap<AssetId, ResolvedBlob> | undefined,
): ResolvedBlob => {
  const resolved = resolvedTextures?.get(texture.id);
  if (!resolved) {
    throw new ExportMaterializationRequiredError(
      `Embedded GLB export requires resolved bytes for texture "${texture.id}".`,
    );
  }
  if (
    Object.isFrozen(resolved) &&
    verifiedResolvedBlobs.get(resolved) === resolvedAuthorityKey(texture)
  ) {
    return resolved;
  }
  return validateResolvedTexture(texture, resolved, {
    remainingBytes: MAX_TEXTURE_BYTES,
  });
};

const resolveTexture = async (
  texture: TextureAsset,
  resolveBlob: BlobResolver,
  budget: TextureByteBudget,
): Promise<readonly [AssetId, ResolvedBlob]> => {
  let resolved: ResolvedBlob | null;
  try {
    resolved = await resolveBlob(texture.source);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new BlobResolutionError(
      'blob.read_failed',
      texture.id,
      texture.source,
      `Failed to resolve texture "${texture.id}": ${reason}`,
    );
  }
  if (!resolved) {
    throw new BlobResolutionError(
      'blob.not_found',
      texture.id,
      texture.source,
      `Texture blob "${texture.source.bucket}/${texture.source.key}" was not found.`,
    );
  }
  return [texture.id, validateResolvedTexture(texture, resolved, budget)];
};

export const resolveGltfTextures = async (
  document: ProjectDocument,
  resolveBlob: BlobResolver,
): Promise<ReadonlyMap<AssetId, ResolvedBlob>> => {
  const budget: TextureByteBudget = {
    remainingBytes: MAX_EXPORT_TEXTURE_BYTES,
  };
  const entries = await Promise.all(
    orderedTextures(document).map((texture) => resolveTexture(texture, resolveBlob, budget)),
  );
  return new Map(entries);
};
