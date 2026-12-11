import type { ExportFormatProfile } from '../../model/exportFormat';
import { javaBlockModelOptions, type ExportAdapterInput } from '../../project/exportInput';
import { exportCompatibilityFor } from './queries';

export function exportProfileForAdapter(input: ExportAdapterInput): ExportFormatProfile | null {
  if (arguments.length !== 1)
    throw new TypeError('exportProfileForAdapter expects exactly one closed input.');
  switch (input.target) {
    case 'glb': {
      const compatibility = exportCompatibilityFor('glb');
      if (!compatibility) return null;
      return {
        ...compatibility.profile,
        modelPath: input.modelPath,
      };
    }
    case 'java_block': {
      const compatibility = exportCompatibilityFor('java_block');
      if (!compatibility) return null;
      return {
        ...compatibility.profile,
        namespace: input.namespace,
        modelPath: input.modelPath,
        ...javaBlockModelOptions(input),
      };
    }
    case 'bedrock': {
      const compatibility = exportCompatibilityFor('bedrock');
      if (!compatibility) return null;
      return {
        ...compatibility.profile,
        namespace: input.namespace,
        modelPath: input.modelPath,
        animationPath: input.modelPath,
        geometryIdentifier: `geometry.${input.modelPath.split('/').join('.')}`,
      };
    }
    case 'geckolib5': {
      const compatibility = exportCompatibilityFor('geckolib5');
      if (!compatibility) return null;
      return {
        ...compatibility.profile,
        namespace: input.namespace,
        modelPath: input.modelPath,
        animationPath: input.modelPath,
        geometryIdentifier: `geometry.${input.modelPath.split('/').join('.')}`,
      };
    }
    default: {
      const exhaustive: never = input;
      return exhaustive;
    }
  }
}
