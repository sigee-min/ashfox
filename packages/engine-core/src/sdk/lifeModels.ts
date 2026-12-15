import { WORLD_FLOCK_MODEL } from '../../../../packages/library/sdk/spec/lifeModels';
import { readSdkCoreFile } from './library';

export const godotLifeModels = () =>
  readSdkCoreFile('godot', 'life_models.gd').replaceAll('@ashfox:life-flock', WORLD_FLOCK_MODEL);

export const unityLifeModels = () =>
  readSdkCoreFile('unity', 'LifeModels.cs').replaceAll('@ashfox:life-flock', WORLD_FLOCK_MODEL);
