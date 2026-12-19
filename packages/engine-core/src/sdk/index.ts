import {
  parseSdkTargetSpec,
  type GeneratedSdkFile,
  type SdkGenerationOptions,
  type SdkTarget,
} from './contract';
import { emitGodotSdk } from './godot';
import { emitThreeSdk } from './three';
import { emitUnitySdk } from './unity';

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
  unity: emitUnitySdk,
  godot: emitGodotSdk,
});

/** Generate zero-dependency runtime SDK source files for a single target or `target@v<major>` spec. */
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

/** Generate runtime SDK source files across all supported engine targets. */
export const generateAllRuntimeSdks = (
  assetIds?: readonly string[],
  options?: Omit<SdkGenerationOptions, 'assetIds'>,
): Readonly<Record<SdkTarget, readonly GeneratedSdkFile[]>> =>
  Object.freeze({
    three: generateRuntimeSdk('three', assetIds, options),
    unity: generateRuntimeSdk('unity', assetIds, options),
    godot: generateRuntimeSdk('godot', assetIds, options),
  });
