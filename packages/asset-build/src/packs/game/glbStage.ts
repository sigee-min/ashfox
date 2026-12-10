import type { Artifact } from '../../bundle/contract';
import type { GameGlbStageResult } from './contract';
import { parseGlb } from './glbCodec';
import { deduplicateParsedGlbTextures } from './sharedTextures';
import { packSharedWorldPropAtlasInPlace } from './worldAtlas';
import { finalizeGlbTarget, type PropRewriteTarget } from './worldRewrite';

const parseGlbStageTargets = (
  files: readonly Artifact[],
  propGlbPaths: ReadonlySet<string>,
): { readonly parsedAll: PropRewriteTarget[]; readonly staticProps: PropRewriteTarget[] } => {
  const candidates: Array<{ readonly file: Artifact; readonly fileIndex: number }> = [];
  files.forEach((file, fileIndex) => {
    if (file.path.endsWith('.glb')) candidates.push({ file, fileIndex });
  });
  if (candidates.length < 2) return { parsedAll: [], staticProps: [] };
  const parsedAll: PropRewriteTarget[] = [];
  const staticProps: PropRewriteTarget[] = [];
  for (const { file, fileIndex } of candidates) {
    const parsed = parseGlb(file.bytes);
    if (!parsed) continue;
    const target: PropRewriteTarget = {
      fileIndex,
      path: file.path,
      gltf: parsed.gltf,
      binChunk: parsed.binChunk,
    };
    parsedAll.push(target);
    if (propGlbPaths.has(file.path)) staticProps.push(target);
  }
  return { parsedAll, staticProps };
};

/** Single-pass GLB pipeline: borrow once -> [WorldPropAtlasPass, SharedTextureDedupePass] -> compact & encode once. */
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
    packAtlases && staticProps.length >= 2
      ? packSharedWorldPropAtlasInPlace(
          staticProps,
          files.map((f) => f.path),
          { propPaths: propGlbPaths },
        )
      : { sharedTextures: [] as readonly Artifact[] };
  const dedupedTextures = deduplicateParsedGlbTextures(parsedAll, deduplicate);
  const sharedTextures = [...atlased.sharedTextures, ...dedupedTextures];
  if (!parsedAll.some((target) => target.dirty)) return { files, sharedTextures };
  const outFiles = [...files];
  for (const target of parsedAll) {
    if (target.dirty) {
      outFiles[target.fileIndex] = { path: target.path, bytes: finalizeGlbTarget(target) };
    }
  }
  return { files: outFiles, sharedTextures };
};
