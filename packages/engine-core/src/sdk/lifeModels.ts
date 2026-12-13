import {
  WORLD_FAUNA_CLIPS,
  WORLD_FLOCK_MODEL,
  WORLD_VEHICLE_MODELS,
  worldModelFiles,
} from '../../../../packages/library/sdk/spec/lifeModels';
import {
  WORLD_NPC_ARCHETYPES,
  worldNpcFile,
} from '../../../../packages/library/sdk/spec/worldManifest';
import { readSdkCoreFile } from './library';

const lifePaths = Object.fromEntries(
  [
    ...WORLD_NPC_ARCHETYPES,
    ...Object.keys(WORLD_FAUNA_CLIPS),
    ...Object.values(WORLD_VEHICLE_MODELS),
  ].map((id) => [id, worldModelFiles(id).map((kind) => worldNpcFile(id, kind))]),
);

export function godotLifeModels(): string {
  return readSdkCoreFile('godot', 'life_models.gd')
    .replace('@ashfox:life-flock', WORLD_FLOCK_MODEL)
    .replace('# @ashfox:life-paths', 'const FILES := ' + JSON.stringify(lifePaths))
    .replace(
      '# @ashfox:vehicle-models',
      'const VEHICLES := ' + JSON.stringify(WORLD_VEHICLE_MODELS),
    );
}

export function unityLifeModels(): string {
  const files = Object.entries(lifePaths).map(
    ([id, paths]) =>
      `            ["${id}"] = new[] { ${paths.map((p) => JSON.stringify(p)).join(', ')} },`,
  );
  const vehicles = Object.entries(WORLD_VEHICLE_MODELS).map(
    ([kind, id]) => `            ["${kind}"] = "${id}",`,
  );
  return readSdkCoreFile('unity', 'LifeModels.cs')
    .replace('@ashfox:life-flock', WORLD_FLOCK_MODEL)
    .replace('// @ashfox:life-paths', files.join('\n'))
    .replace('// @ashfox:vehicle-models', vehicles.join('\n'));
}
