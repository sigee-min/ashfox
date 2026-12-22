import type { HookSchemaDecl } from '../hooks/contract';

export const SDK_TARGETS = ['three', 'bevy'] as const;

export type SdkTarget = (typeof SDK_TARGETS)[number];

export const SUPPORTED_SDK_MAJORS = Object.freeze({
  three: Object.freeze(['v185'] as const),
  bevy: Object.freeze(['v0.20.1'] as const),
});

export const LATEST_SDK_MAJOR = Object.freeze({
  three: 'v185',
  bevy: 'v0.20.1',
} as const);

export type SdkMajor<T extends SdkTarget = SdkTarget> = (typeof SUPPORTED_SDK_MAJORS)[T][number];

/** Resolve an explicit `target@v<major>` or bare `target` spec, failing closed on unsupported majors. */
export const parseSdkTargetSpec = (
  spec: string,
): { readonly target: SdkTarget; readonly major: SdkMajor } => {
  const raw = spec.trim();
  const at = raw.indexOf('@');
  const targetPart = at >= 0 ? raw.slice(0, at) : raw;
  const majorPart = at >= 0 ? raw.slice(at + 1) : undefined;
  if (!SDK_TARGETS.includes(targetPart as SdkTarget)) {
    throw new Error(`Unsupported SDK target "${spec}"; expected one of ${SDK_TARGETS.join(', ')}.`);
  }
  const target = targetPart as SdkTarget;
  if (majorPart === undefined) {
    return { target, major: LATEST_SDK_MAJOR[target] };
  }
  const supported = SUPPORTED_SDK_MAJORS[target] as readonly string[];
  if (!majorPart || !supported.includes(majorPart)) {
    throw new Error(
      `Unsupported major version "${majorPart}" for SDK target "${target}"; supported majors: ${supported.join(', ')}.`,
    );
  }
  return { target, major: majorPart as SdkMajor<typeof target> };
};

export const resolveSdkMajor = <T extends SdkTarget>(target: T, major?: string): SdkMajor<T> => {
  if (major === undefined) return LATEST_SDK_MAJOR[target];
  return parseSdkTargetSpec(`${target}@${major}`).major as SdkMajor<T>;
};

export interface GeneratedSdkFile {
  readonly target: SdkTarget;
  readonly fileName: string;
  readonly content: string;
}

export interface SdkGenerationOptions {
  readonly major?: string;
  readonly namespace?: string;
  readonly hookNamespace?: string;
  readonly classPrefix?: string;
  readonly assetIds?: readonly string[];
  readonly hookSchemas?: readonly HookSchemaDecl[];
}
