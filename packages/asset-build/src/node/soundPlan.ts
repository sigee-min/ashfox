import type { SoundBudget, SoundOutputRaw, SoundPreviewRaw } from '@ashfox/audio-core';
import {
  compileHooksForWorkspaceFile,
  hasHooksContent,
  hookSourceFailure,
  prepareDirectorySound,
  validateAssetDeclarations,
  type DirectoryFile,
} from '@ashfox/engine-core';
import { failureFromDiagnostics } from '../bundle/failure';
import { json } from '../shared/digest';

export interface PreparedNodeSound {
  readonly entryId: string;
  readonly resolvedRecipe: Readonly<Record<string, unknown>>;
  readonly budget: SoundBudget;
  readonly soundPaths: readonly string[];
  readonly outputs: readonly SoundOutputRaw[];
  readonly previews: readonly SoundPreviewRaw[];
}

export const prepareNodeSound = (
  files: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  entryName: string,
): PreparedNodeSound => {
  const prepared = prepareDirectorySound(files, entryPath);
  if (prepared.unit.id !== entryName) {
    throw new Error('Entry name must match sound id: ' + entryPath);
  }
  validateAssetDeclarations('sound', prepared.unit.outputs, prepared.unit.previews, entryPath);
  return {
    entryId: prepared.unit.id,
    resolvedRecipe: prepared.resolvedRecipe,
    budget: prepared.budget,
    soundPaths: prepared.soundPaths,
    outputs: prepared.unit.outputs,
    previews: prepared.unit.previews,
  };
};

export const resolveSoundEntryHooksJson = (
  sourcePath: string,
  files: readonly DirectoryFile[],
): string | undefined => {
  const res = compileHooksForWorkspaceFile(sourcePath, new Map(files.map((f) => [f.path, f])));
  if (!res.ok) {
    throw failureFromDiagnostics(
      res.diagnostics.filter((d) => d.severity === 'error').map(hookSourceFailure),
    );
  }
  return hasHooksContent(res.document) ? json(res.document) : undefined;
};
