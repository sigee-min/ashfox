import type { HooksDocument } from '../../../hooks/contract';
import type { AssetId } from '../../../model';
import type { ResolvedBlob } from '../../contract';
import type { MaterializedTextureFile } from '../../texture';
import type { GltfDocument } from './contract';
import type { MegaAtlasRect } from './material/atlasPack';

export interface GltfBuildOptions {
  readonly quantize?: boolean;
  readonly includeLods?: boolean;
  readonly packMegaAtlas?: boolean;
  readonly optimized?: boolean;
  readonly hooks?: HooksDocument;
  resolvedTextures?: ReadonlyMap<AssetId, ResolvedBlob>;
}

export interface GltfAtlasMeta {
  readonly materialByTextureId: ReadonlyMap<string, number>;
  readonly singleSidedMaterialByTextureId: ReadonlyMap<string, number>;
  readonly uvRectByTextureId: ReadonlyMap<string, MegaAtlasRect>;
}

export interface CompiledGltf {
  document: GltfDocument;
  binary: Uint8Array;
  textureFiles: MaterializedTextureFile[];
  atlasMeta?: GltfAtlasMeta;
}
