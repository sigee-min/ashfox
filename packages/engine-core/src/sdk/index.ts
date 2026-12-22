import type { SdkGenerationOptions } from './contract';
import { emitGodotSdk } from './godot';
import { emitThreeSdk } from './three';
import { emitUnitySdk } from './unity';

// Legacy test-only closure retained solely for protected hooksguard.test.ts (#3650).
// Production code imports packages/engine-core/src/sdk/public.ts exclusively.
const SDK_TARGETS = ['three', 'unity', 'godot'] as const;
export type SdkTarget = (typeof SDK_TARGETS)[number];

const SUPPORTED_SDK_MAJORS = Object.freeze({
  three: Object.freeze(['v185'] as const),
  unity: Object.freeze(['v6'] as const),
  godot: Object.freeze(['v4'] as const),
});

const LATEST_SDK_MAJOR = Object.freeze({
  three: 'v185',
  unity: 'v6',
  godot: 'v4',
} as const);

interface GeneratedSdkFile {
  readonly target: SdkTarget;
  readonly fileName: string;
  readonly content: string;
}

const parseLegacySpec = (spec: string): { readonly target: SdkTarget; readonly major: string } => {
  const raw = spec.trim();
  const at = raw.indexOf('@');
  const targetPart = at >= 0 ? raw.slice(0, at) : raw;
  const majorPart = at >= 0 ? raw.slice(at + 1) : undefined;
  if (!SDK_TARGETS.includes(targetPart as SdkTarget)) {
    throw new Error(`Unsupported SDK target "${spec}"; expected one of ${SDK_TARGETS.join(', ')}.`);
  }
  const target = targetPart as SdkTarget;
  if (majorPart === undefined) return { target, major: LATEST_SDK_MAJOR[target] };
  const supported = SUPPORTED_SDK_MAJORS[target] as readonly string[];
  if (!majorPart || !supported.includes(majorPart)) {
    throw new Error(
      `Unsupported major version "${majorPart}" for SDK target "${target}"; supported majors: ${supported.join(', ')}.`,
    );
  }
  return { target, major: majorPart };
};

const emitLegacyThreeSdk = (options?: SdkGenerationOptions): readonly GeneratedSdkFile[] =>
  emitThreeSdk(options).map((file) => Object.freeze({ ...file, target: 'three' as const }));

const SDK_GENERATORS: Readonly<
  Record<SdkTarget, (options?: SdkGenerationOptions) => readonly GeneratedSdkFile[]>
> = Object.freeze({
  three: emitLegacyThreeSdk,
  unity: emitUnitySdk,
  godot: emitGodotSdk,
});

export const generateRuntimeSdk = (
  targetOrSpec: string,
  assetIds?: readonly string[],
  options?: Omit<SdkGenerationOptions, 'assetIds'>,
): readonly GeneratedSdkFile[] => {
  const { target, major } = parseLegacySpec(targetOrSpec);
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

export const generateAllRuntimeSdks = (
  assetIds?: readonly string[],
  options?: Omit<SdkGenerationOptions, 'assetIds'>,
): Readonly<Record<SdkTarget, readonly GeneratedSdkFile[]>> =>
  Object.freeze({
    three: generateRuntimeSdk('three', assetIds, options),
    unity: generateRuntimeSdk('unity', assetIds, options),
    godot: generateRuntimeSdk('godot', assetIds, options),
  });
