import type { AmbienceCompiledSound } from '@ashfox/engine-core';
import type {
  AmbiencePresetId,
  RoomProgram,
  WorldAmbiencePresetWire,
  WorldAmbienceWire,
} from '../../../../library/sdk/spec/ambience';
import { sourceReader, type GameAssetPack } from '@ashfox/engine-core/exports/nonWorld';
import { decodeUtf8 } from '@ashfox/internal-contracts';
import {
  REGIONAL_INDEX_FILE,
  joinRegionalFile,
  readRegionalHeader,
  type RegionalPointer,
  type RegionalScene,
} from '../../../../library/sdk/spec/regionalIndex';
import { BuildFailure } from '../../bundle/contract';
import { json } from '../../shared/digest';
import type { PackBuilder } from '../builder';
import type { GamePackOptions } from './contract';

const mergeWorldAmbience = (
  ambience: WorldAmbienceWire,
  presets: Record<AmbiencePresetId, WorldAmbiencePresetWire>,
  reverb: Record<string, RoomProgram['impulses'][string]>,
): boolean => {
  let merged = false;
  for (const [id, preset] of Object.entries(ambience.presets)) {
    if (!preset) continue;
    const previous = presets[id as AmbiencePresetId];
    if (previous && json(previous) !== json(preset)) {
      throw new BuildFailure('pack.ambience-source', `Conflicting world ambience preset: ${id}`);
    }
    presets[id as AmbiencePresetId] = preset;
    merged = true;
  }
  for (const [id, response] of Object.entries(ambience.acoustics?.impulses ?? {})) {
    const previous = reverb[id];
    if (previous && json(previous) !== json(response)) {
      throw new BuildFailure('pack.ambience-source', `Conflicting world ambience reverb: ${id}`);
    }
    reverb[id] = response;
    merged = true;
  }
  return merged;
};

/** What a world plays, from the scene file of the generation its pointer names. */
const soundscapeOf = (pointer: string, builder: PackBuilder): RegionalScene['soundscape'] => {
  const { generation, indexParts } = JSON.parse(
    decodeUtf8(builder.bytes(pointer)),
  ) as RegionalPointer;
  const under = `${pointer.slice(0, pointer.lastIndexOf('/'))}/generations/${generation}/`;
  const text = (file: Parameters<typeof joinRegionalFile>[0]): string =>
    decodeUtf8(joinRegionalFile(file, (path) => builder.bytes(under + path)));
  const index = text({ path: REGIONAL_INDEX_FILE, parts: indexParts });
  const { scene } = readRegionalHeader(index.slice(0, index.indexOf('\n')));
  return (JSON.parse(text(scene)) as RegionalScene).soundscape;
};

const collectMergedWorldAmbience = (
  bindings: readonly GameAssetPack['assets'][number][],
  builder: PackBuilder,
): WorldAmbienceWire | null => {
  const presets: Record<AmbiencePresetId, WorldAmbiencePresetWire> = {};
  const reverb: Record<string, RoomProgram['impulses'][string]> = {};
  let hasAny = false;
  for (const binding of bindings) {
    if (builder.asset(binding.source).kind !== 'world') continue;
    const metaPath = builder.sourceFiles(binding.source).worldMetaPath;
    if (!metaPath) continue;
    const { presets: played, acoustics } = soundscapeOf(metaPath, builder);
    const ambience = { emitters: [], enclosures: [], beds: [], acoustics, presets: played };
    if (mergeWorldAmbience(ambience, presets, reverb)) hasAny = true;
  }
  if (!hasAny) return null;
  const hasReverb = Object.keys(reverb).length > 0;
  return {
    emitters: [],
    enclosures: [],
    beds: [],
    presets,
    ...(hasReverb
      ? { acoustics: { profiles: {}, zones: [], surfaces: {}, impulses: reverb } }
      : {}),
  };
};

const assertAmbienceIdsAvailable = (
  ambience: WorldAmbienceWire,
  bindings: readonly GameAssetPack['assets'][number][],
): void => {
  const ids = new Set<string>();
  for (const preset of Object.values(ambience.presets)) {
    for (const layer of preset.layers) ids.add(layer.sound.toLowerCase());
  }
  for (const id of Object.keys(ambience.acoustics?.impulses ?? {})) {
    if (ids.has(id.toLowerCase())) {
      throw new BuildFailure(
        'pack.ambience-collision',
        `Generated ambience asset ID overlaps: ${id}`,
      );
    }
    ids.add(id.toLowerCase());
  }
  const collision = bindings.find(({ id }) => ids.has(id.toLowerCase()));
  if (collision) {
    throw new BuildFailure(
      'pack.ambience-collision',
      `Asset ID is reserved for world ambience: ${collision.id}`,
    );
  }
};

export const compileWorldAmbienceSounds = (
  bindings: GameAssetPack['assets'],
  builder: PackBuilder,
  { worldAmbience, ambienceSources }: GamePackOptions,
): readonly AmbienceCompiledSound[] => {
  if (!worldAmbience) {
    const world = bindings.find(({ source }) => builder.asset(source).kind === 'world');
    if (world)
      throw new BuildFailure(
        'pack.domain-unavailable',
        `World pack binding requires the world build entry: ${world.id}`,
      );
    return [];
  }
  const merged = collectMergedWorldAmbience(bindings, builder);
  if (!merged) return [];
  assertAmbienceIdsAvailable(merged, bindings);
  if (!ambienceSources) {
    throw new BuildFailure(
      'pack.ambience-source',
      'World ambience requires its effective source files',
    );
  }
  const { ambience: resolved } = worldAmbience.resolveWorldAmbience(
    'pack.world',
    sourceReader(ambienceSources),
    ambienceSources.keys(),
  );
  return worldAmbience.compileAmbienceSoundAssets(merged, resolved, ambienceSources);
};
