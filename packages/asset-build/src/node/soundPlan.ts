import {
  soundRecipeBudget,
  SoundError,
  type SoundBudget,
  type SoundOutputRaw,
  type SoundPreviewRaw,
} from '@ashfox/audio-core';
import {
  compileHooksForWorkspaceFile,
  prepareDirectorySound,
  hookSourceFailure,
  validateAssetDeclarations,
  type DirectoryFile,
  type BuildModuleGraph,
  type WorkspaceHookSourceReader,
} from '@ashfox/engine-core/exports/nonWorld';
import type { LineTableSpan } from '@ashfox/internal-contracts';
import { serializeHooksDocument } from '../bundle/delivery/contract';
import { failureFromDiagnostics } from '../bundle/failure';
import { digest, json } from '../shared/digest';
import { readSoundInputs } from './snapshot';
import { cacheMetadata } from './cacheSchema';
import { cacheShape, type Guard } from './cacheShape';
import { isCanonicalSoundHooksJson } from './hookCache';

export interface PreparedNodeSound {
  readonly entryId: string;
  readonly resolvedRecipe: Readonly<Record<string, unknown>>;
  readonly budget: SoundBudget;
  readonly soundPaths: readonly string[];
  readonly outputs: readonly SoundOutputRaw[];
  readonly previews: readonly SoundPreviewRaw[];
  readonly hooksJson: string | null;
  /** Integrity evidence for the sidecar, including the intentional absence of one. */
  readonly hooksHash: string;
}

const previewSpan = cacheShape.record({
  start: cacheMetadata.position,
  end: cacheMetadata.position,
});
const previewSpans: Guard<Readonly<Record<string, LineTableSpan>>> = (
  value,
): value is Readonly<Record<string, LineTableSpan>> =>
  cacheShape.object(value) && Object.values(value).every(previewSpan);

const preparedSound: Guard<PreparedNodeSound> = cacheShape.record({
  entryId: cacheShape.text,
  resolvedRecipe: cacheShape.object,
  budget: cacheShape.record({
    eventFrames: cacheShape.count,
    weightedFrames: cacheShape.count,
    outputFrames: cacheShape.count,
    variantWork: cacheShape.array(
      cacheShape.record({ id: cacheShape.text, weightedFrames: cacheShape.count }),
    ),
  }),
  soundPaths: cacheShape.array(cacheShape.text),
  outputs: cacheShape.array(cacheShape.output),
  previews: cacheShape.array(
    cacheShape.record({
      name: cacheShape.text,
      properties: cacheShape.object,
      fieldSpans: previewSpans,
    }),
  ),
  hooksJson: cacheShape.union(cacheShape.text, cacheShape.literal(null)),
  hooksHash: cacheShape.hash,
});

const soundHooksHash = (hooksJson: PreparedNodeSound['hooksJson']): string =>
  digest(json(hooksJson));

export const validPreparedSound = (
  value: unknown,
  entryName: string,
): value is PreparedNodeSound => {
  if (
    !preparedSound(value) ||
    value.entryId !== entryName ||
    value.resolvedRecipe.id !== entryName ||
    (value.hooksJson !== null && !isCanonicalSoundHooksJson(value.hooksJson, entryName)) ||
    value.hooksHash !== soundHooksHash(value.hooksJson)
  )
    return false;
  validateAssetDeclarations('sound', value.outputs, value.previews, entryName);
  return json(soundRecipeBudget(value.resolvedRecipe)) === json(value.budget);
};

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
  modules: BuildModuleGraph,
  readSource?: WorkspaceHookSourceReader,
): PreparedNodeSound => {
  const prepared = modules.sound(entryPath);
  checkSoundEntry(prepared, entryName, entryPath);
  const hooksJson = resolveSoundEntryHooksJson(entryPath, files, readSource);
  return {
    entryId: prepared.unit.id,
    resolvedRecipe: prepared.resolvedRecipe,
    budget: prepared.budget,
    soundPaths: prepared.soundPaths,
    outputs: prepared.unit.outputs,
    previews: prepared.unit.previews,
    hooksJson,
    hooksHash: soundHooksHash(hooksJson),
  };
};

const checkSoundEntry = (
  prepared: ReturnType<typeof prepareDirectorySound>,
  entryName: string,
  entryPath: string,
) => {
  if (prepared.unit.id !== entryName) {
    throw new Error('Entry name must match sound id: ' + entryPath);
  }
  validateAssetDeclarations('sound', prepared.unit.outputs, prepared.unit.previews, entryPath);
};

export const previewFiles = (input: string, variant: string, seed: number) => {
  const { files, path, entry } = readSoundInputs(input);
  const prepared = prepareDirectorySound(files, path, undefined, undefined, seed);
  checkSoundEntry(prepared, entry.entryName, path);
  if (!prepared.unit.body.sfx)
    return prepared.unit.report(new SoundError('recipe.id', 'sound preview requires sfx layers'));
  const inputs = prepared.soundPaths.map((path) => ({
    path,
    sha256: digest(files.get(path)!.source),
  }));
  const output: { path: string; bytes: Uint8Array }[] = [];
  const taps: { file: string; location: string; startFrame: number | null; gain: number }[] = [];
  let maxSumError = 0;
  const { wav, ...metadata } = prepared.recipe.compile(path, {
    variant,
    capture(stems, error) {
      maxSumError = error;
      for (const { layer, wav, startFrame, gain } of stems) {
        const file = layer + '.wav';
        output.push({ path: file, bytes: wav });
        taps.push({ file, location: 'post-voice-fx-duck-pre-space', startFrame, gain });
      }
    },
  })[0]!;
  output.push({ path: 'mix.wav', bytes: wav });
  taps.push({ file: 'mix.wav', location: 'production-master', startFrame: 0, gain: 1 });
  return { output, manifest: { ...metadata, seed, inputs, taps, maxSumError } };
};
