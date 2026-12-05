import type { Artifact } from '../../bundle/contract';
import type { GameGlbStageResult } from './contract';
import { deduplicateSharedGlbTextures } from './sharedTextures';
import { packSharedWorldPropAtlas } from './worldAtlas';

/** Runs static-prop atlas packing and shared GLB texture deduplication. */
export const defaultGlbStageTransform = (
  files: readonly Artifact[],
  propGlbPaths: ReadonlySet<string>,
  deduplicate: boolean,
  packAtlases: boolean,
): GameGlbStageResult => {
  const worldAtlased =
    deduplicate && packAtlases && propGlbPaths.size >= 2
      ? packSharedWorldPropAtlas(files, { propPaths: propGlbPaths })
      : { files, sharedTextures: [] as readonly Artifact[] };
  const deduped = deduplicateSharedGlbTextures(worldAtlased.files, deduplicate);
  return {
    files: deduped.files,
    sharedTextures: [...worldAtlased.sharedTextures, ...deduped.sharedTextures],
  };
};
