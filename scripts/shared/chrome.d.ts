export declare const LINUX_GL_ARGS: readonly string[];

export interface ChromeLaunchOptions {
  readonly profile: string;
  readonly width: number;
  readonly height: number;
  readonly url: string;
  readonly extraArgs?: readonly string[];
  readonly platform?: NodeJS.Platform;
}

export declare const findChromeExecutable: (
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
) => string | null;

export declare const chromeLaunchArgs: (options: ChromeLaunchOptions) => string[];
