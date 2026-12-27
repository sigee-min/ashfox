import { renderSpaceImpulseResponse, type SoundProduct } from '@ashfox/audio-core';
import { compareText, fnv1a32 } from '@ashfox/internal-contracts';
import {
  type AmbiencePresetId,
  type WorldAmbienceWire,
} from '../../../../../packages/library/sdk/spec/ambience';
import { virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import type { DirectoryFileIndex } from '../directory/imports';
import { compilePreparedSound, prepareDirectorySound } from '../directory/sound';
import type { ResolvedWorldAmbience } from './ambienceDesign';

export interface AmbienceCompiledSound {
  /** Game-manifest `kind: 'sound'` asset id (e.g. `ambience/nature/river_current`). */
  readonly id: string;
  readonly sounds: readonly SoundProduct[];
}

interface LayerSoundTarget {
  readonly id: string;
  readonly moduleSpecifier: string;
  readonly voice: string;
  readonly loop: boolean;
}

const collectLayerTargets = (
  ambience: WorldAmbienceWire,
  resolved: ResolvedWorldAmbience,
): readonly LayerSoundTarget[] => {
  const byId = new Map<string, LayerSoundTarget>();
  for (const presetId of Object.keys(ambience.presets).sort(compareText)) {
    const spec = resolved.presets[presetId as AmbiencePresetId];
    const wire = ambience.presets[presetId as AmbiencePresetId];
    if (!spec || !wire || wire.layers.length !== spec.layers.length) {
      throw new Error(`Ambience preset "${presetId}" does not match its source`);
    }
    for (const [index, layer] of spec.layers.entries()) {
      if (wire.layers[index]?.sound !== layer.sound) {
        throw new Error(
          `Unresolved ambience sound "${wire.layers[index]?.sound}" in "${presetId}"`,
        );
      }
      const existing = byId.get(layer.sound);
      const isLoop = layer.intervalS === undefined;
      if (!existing || (isLoop && !existing.loop)) {
        byId.set(layer.sound, {
          id: layer.sound,
          moduleSpecifier: layer.moduleSpecifier,
          voice: layer.voice,
          loop: isLoop,
        });
      }
    }
  }
  return [...byId.values()].sort((a, b) => compareText(a.id, b.id));
};

const compileLayerSound = (
  target: LayerSoundTarget,
  files: DirectoryFileIndex,
): AmbienceCompiledSound => {
  const entryPath = virtualLibraryLogicalPath(target.moduleSpecifier);
  const hash = fnv1a32(target.id);
  const prepared = prepareDirectorySound(files, entryPath, undefined, {
    voice: target.voice,
    loop: target.loop,
    id: `amb_${target.voice.toLowerCase().slice(0, 20)}_${(hash >>> 0).toString(36).slice(0, 6)}`,
    seed: (hash % 899_999) + 1001,
  });
  const compiled = compilePreparedSound(prepared, entryPath);
  return Object.freeze({ id: target.id, sounds: compiled.sounds });
};

/**
 * Compiles every std sound module voice referenced by `ambience.presets` and every reverb IR
 * referenced by `ambience.acoustics` deterministically through `@ashfox/audio-core`.
 */
export const compileAmbienceSoundAssets = (
  ambience: WorldAmbienceWire,
  resolved: ResolvedWorldAmbience,
  sourceFiles: DirectoryFileIndex,
): readonly AmbienceCompiledSound[] => {
  const files = Object.assign(new Map(sourceFiles), { packages: sourceFiles.packages });
  const out: AmbienceCompiledSound[] = collectLayerTargets(ambience, resolved).map((target) =>
    compileLayerSound(target, files),
  );
  for (const [id, response] of Object.entries(ambience.acoustics?.impulses ?? {})) {
    out.push({ id, sounds: [renderSpaceImpulseResponse(id, response)] });
  }
  out.sort((a, b) => compareText(a.id, b.id));
  return Object.freeze(out);
};
