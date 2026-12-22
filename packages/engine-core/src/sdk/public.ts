import { emitBevySdk } from './bevy';
import {
  parseSdkTargetSpec,
  type GeneratedSdkFile,
  type SdkGenerationOptions,
  type SdkTarget,
} from './contract';
import { emitThreeSdk } from './three';

export {
  LATEST_SDK_MAJOR,
  SDK_TARGETS,
  SUPPORTED_SDK_MAJORS,
  parseSdkTargetSpec,
  resolveSdkMajor,
  type GeneratedSdkFile,
  type SdkGenerationOptions,
  type SdkMajor,
  type SdkTarget,
} from './contract';

export const SDK_GENERATORS: Readonly<
  Record<SdkTarget, (options?: SdkGenerationOptions) => readonly GeneratedSdkFile[]>
> = Object.freeze({
  three: emitThreeSdk,
  bevy: emitBevySdk,
});

/** Generate runtime SDK files for a single supported target (`three` or `bevy`) or `target@<version>` spec. */
export const generateRuntimeSdk = (
  targetOrSpec: string,
  assetIds?: readonly string[],
  options?: Omit<SdkGenerationOptions, 'assetIds'>,
): readonly GeneratedSdkFile[] => {
  const { target, major } = parseSdkTargetSpec(targetOrSpec);
  if (options?.major !== undefined && options.major !== major) {
    throw new Error(
      `Conflicting major version "${options.major}" vs "${major}" for SDK target "${target}".`,
    );
  }
  return SDK_GENERATORS[target]({
    ...options,
    major,
    ...(assetIds ? { assetIds } : {}),
  });
};

/** Generate runtime SDK files across all supported targets (`three` and `bevy`). */
export const generateAllRuntimeSdks = (
  assetIds?: readonly string[],
  options?: Omit<SdkGenerationOptions, 'assetIds'>,
): Readonly<Record<SdkTarget, readonly GeneratedSdkFile[]>> =>
  Object.freeze({
    three: generateRuntimeSdk('three', assetIds, options),
    bevy: generateRuntimeSdk('bevy', assetIds, options),
  });
