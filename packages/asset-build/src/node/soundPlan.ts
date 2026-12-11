import type { SoundBudget, SoundOutputRaw, SoundPreviewRaw } from '@ashfox/audio-core';
import {
  compileHooksForWorkspaceFile,
  hookSourceFailure,
  prepareDirectorySound,
  validateAssetDeclarations,
  type DirectoryFile,
  type WorkspaceHookSourceReader,
} from '@ashfox/engine-core';
import { serializeHooksDocument } from '../bundle/delivery/contract';
import { failureFromDiagnostics } from '../bundle/failure';

export interface PreparedNodeSound {
  readonly entryId: string;
  readonly resolvedRecipe: Readonly<Record<string, unknown>>;
  readonly budget: SoundBudget;
  readonly soundPaths: readonly string[];
  readonly outputs: readonly SoundOutputRaw[];
  readonly previews: readonly SoundPreviewRaw[];
  readonly hooksJson: string | null;
}

const resolveSoundEntryHooksJson = (
  sourcePath: string,
  files: ReadonlyMap<string, DirectoryFile>,
  readSource?: WorkspaceHookSourceReader,
): string | null => {
  const res = compileHooksForWorkspaceFile(sourcePath, files, undefined, undefined, readSource);
  if (!res.ok) {
    throw failureFromDiagnostics(
      res.diagnostics.filter((d) => d.severity === 'error').map(hookSourceFailure),
    );
  }
  return serializeHooksDocument(res.document) ?? null;
};

export const prepareNodeSound = (
  files: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  entryName: string,
  readSource?: WorkspaceHookSourceReader,
): PreparedNodeSound => {
  const prepared = prepareDirectorySound(files, entryPath);
  if (prepared.unit.id !== entryName) {
    throw new Error('Entry name must match sound id: ' + entryPath);
  }
  validateAssetDeclarations('sound', prepared.unit.outputs, prepared.unit.previews, entryPath);
  const hooksJson = resolveSoundEntryHooksJson(entryPath, files, readSource);
  return {
    entryId: prepared.unit.id,
    resolvedRecipe: prepared.resolvedRecipe,
    budget: prepared.budget,
    soundPaths: prepared.soundPaths,
    outputs: prepared.unit.outputs,
    previews: prepared.unit.previews,
    hooksJson,
  };
};
