import {
  parseSdkTargetSpec,
  type GeneratedSdkFile,
  type SdkGenerationOptions,
  type SdkManifestInput,
  type SdkTarget,
  type SdkTargetStrategy,
} from './contract';
import { GODOT_SDK_STRATEGY } from './godot';
import { THREE_SDK_STRATEGY } from './three';
import { UNITY_SDK_STRATEGY } from './unity';

export {
  LATEST_SDK_MAJOR,
  SDK_TARGETS,
  SUPPORTED_SDK_MAJORS,
  parseSdkTargetSpec,
  resolveSdkMajor,
  type GeneratedSdkFile,
  type ResolvedSdkSpec,
  type SdkGenerationOptions,
  type SdkMajor,
  type SdkManifestAsset,
  type SdkManifestInput,
  type SdkTarget,
} from './contract';

export const SDK_GENERATORS: Readonly<Record<SdkTarget, SdkTargetStrategy>> = Object.freeze({
  three: THREE_SDK_STRATEGY,
  unity: UNITY_SDK_STRATEGY,
  godot: GODOT_SDK_STRATEGY,
});

/** Generate zero-dependency runtime SDK source files for a single target or `target@v<major>` spec. */
export const generateRuntimeSdk = (
  targetOrSpec: string,
  manifest?: SdkManifestInput,
  options?: Omit<SdkGenerationOptions, 'manifest'>,
): readonly GeneratedSdkFile[] => {
  const { target, major } = parseSdkTargetSpec(targetOrSpec);
  if (options?.major !== undefined && options.major !== major) {
    throw new Error(
      `Conflicting major version "${options.major}" vs "${major}" for SDK target "${target}".`,
    );
  }
  return SDK_GENERATORS[target].files({
    ...options,
    major,
    ...(manifest ? { manifest } : {}),
  });
};

/** Generate runtime SDK source files across all supported engine targets. */
export const generateAllRuntimeSdks = (
  manifest?: SdkManifestInput,
  options?: Omit<SdkGenerationOptions, 'manifest'>,
): Readonly<Record<SdkTarget, readonly GeneratedSdkFile[]>> =>
  Object.freeze({
    three: generateRuntimeSdk('three', manifest, options),
    unity: generateRuntimeSdk('unity', manifest, options),
    godot: generateRuntimeSdk('godot', manifest, options),
  });
