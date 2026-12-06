import type { Artifact } from '../../bundle/contract';
import type { GameGlbStageResult } from './contract';
import { encodeGlb, parseGlb } from './glbCodec';
import { deduplicateParsedGlbTextures } from './sharedTextures';
import { packSharedWorldPropAtlasInPlace } from './worldAtlas';
import type { PropRewriteTarget } from './worldRewrite';

const parseGlbStageTargets = (
  files: readonly Artifact[],
  propGlbPaths: ReadonlySet<string>,
): { readonly parsedAll: PropRewriteTarget[]; readonly staticProps: PropRewriteTarget[] } => {
  const parsedAll: PropRewriteTarget[] = [];
  const staticProps: PropRewriteTarget[] = [];
  files.forEach((file, fileIndex) => {
    if (!file.path.endsWith('.glb')) return;
    const parsed = parseGlb(file.bytes);
    if (!parsed) return;
    const target: PropRewriteTarget = {
      fileIndex,
      path: file.path,
      gltf: parsed.gltf,
      binChunk: parsed.binChunk,
    };
    parsedAll.push(target);
    const isStatic = propGlbPaths.has(file.path);
    if (isStatic) staticProps.push(target);
  });
  return { parsedAll, staticProps };
};

/** Single-pass GLB pipeline: parse once -> [WorldPropAtlasPass, SharedTextureDedupePass] -> encode once. */
export const defaultGlbStageTransform = (
  files: readonly Artifact[],
  propGlbPaths: ReadonlySet<string>,
  deduplicate: boolean,
  packAtlases: boolean,
): GameGlbStageResult => {
  if (!deduplicate) return { files, sharedTextures: [] };
  const { parsedAll, staticProps } = parseGlbStageTargets(files, propGlbPaths);
  if (parsedAll.length < 2) return { files, sharedTextures: [] };
  const atlased =
    packAtlases && propGlbPaths.size >= 2
      ? packSharedWorldPropAtlasInPlace(
          staticProps,
          files.map((f) => f.path),
          { propPaths: propGlbPaths },
        )
      : { sharedTextures: [] as readonly Artifact[] };
  const dedupedTextures = deduplicateParsedGlbTextures(parsedAll, deduplicate);
  const outFiles = [...files];
  for (const target of parsedAll) {
    if (target.dirty) {
      outFiles[target.fileIndex] = {
        path: target.path,
        bytes: encodeGlb(target.gltf, target.binChunk),
      };
    }
  }
  return {
    files: outFiles,
    sharedTextures: [...atlased.sharedTextures, ...dedupedTextures],
  };
};
