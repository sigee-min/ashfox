import type {
  ExportFormatProfile,
  Gltf2ExportProfile,
  MinecraftActorDeliveryFields,
  MinecraftBedrockExportProfile,
  MinecraftJavaBlockExportProfile,
  MinecraftJavaGeckoLib5ExportProfile,
} from '../../model/exportFormat';
import { javaBlockModelOptions, type ExportAdapterInput } from '../../project/exportInput';
import { exportCompatibilityFor } from './queries';

type MinecraftActorAdapterInput = Extract<ExportAdapterInput, { target: 'bedrock' | 'geckolib5' }>;

type ExportProfileForTarget<TTarget extends ExportAdapterInput['target']> = TTarget extends 'glb'
  ? Gltf2ExportProfile
  : TTarget extends 'java_block'
    ? MinecraftJavaBlockExportProfile
    : TTarget extends 'bedrock'
      ? MinecraftBedrockExportProfile
      : TTarget extends 'geckolib5'
        ? MinecraftJavaGeckoLib5ExportProfile
        : never;

const actorDeliveryFields = (input: MinecraftActorAdapterInput): MinecraftActorDeliveryFields => ({
  namespace: input.namespace,
  modelPath: input.modelPath,
  animationPath: input.modelPath,
  geometryIdentifier: `geometry.${input.modelPath.split('/').join('.')}`,
});

export function exportProfileForAdapter<TInput extends ExportAdapterInput>(
  input: TInput,
): ExportProfileForTarget<TInput['target']> | null;
export function exportProfileForAdapter(input: ExportAdapterInput): ExportFormatProfile | null {
  if (arguments.length !== 1)
    throw new TypeError('exportProfileForAdapter expects exactly one closed input.');
  switch (input.target) {
    case 'glb': {
      const compatibility = exportCompatibilityFor('glb');
      if (!compatibility) return null;
      const profile: Gltf2ExportProfile = {
        ...compatibility.profile,
        modelPath: input.modelPath,
      };
      return profile;
    }
    case 'java_block': {
      const compatibility = exportCompatibilityFor('java_block');
      if (!compatibility) return null;
      const profile: MinecraftJavaBlockExportProfile = {
        ...compatibility.profile,
        namespace: input.namespace,
        modelPath: input.modelPath,
        ...javaBlockModelOptions(input),
      };
      return profile;
    }
    case 'bedrock': {
      const compatibility = exportCompatibilityFor('bedrock');
      if (!compatibility) return null;
      const profile: MinecraftBedrockExportProfile = {
        ...compatibility.profile,
        ...actorDeliveryFields(input),
      };
      return profile;
    }
    case 'geckolib5': {
      const compatibility = exportCompatibilityFor('geckolib5');
      if (!compatibility) return null;
      const profile: MinecraftJavaGeckoLib5ExportProfile = {
        ...compatibility.profile,
        ...actorDeliveryFields(input),
      };
      return profile;
    }
    default: {
      const exhaustive: never = input;
      return exhaustive;
    }
  }
}
