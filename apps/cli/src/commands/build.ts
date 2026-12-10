import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  BuildFailure,
  compileNodeBundle,
  publishBundle,
  readSnapshot,
  withOutputLocks,
} from '@ashfox/asset-build';
import { SDK_TARGETS, type SdkTarget } from '@ashfox/engine-core';
import { assertNoStrictWarnings, writeCliSuccess } from '../diagnostics';
import {
  hasSettingsOverride,
  parseEnvSettings,
  parseSetOverrides,
  resolveCliSettings,
} from '../settings/env';
import { CLI_USAGE } from './usage';

const BUILD_USAGE = `Usage: ashfox ${CLI_USAGE.build.synopsis}`;
const SDK_TARGET_USAGE = SDK_TARGETS.join('|');
type ExplicitSdkTargets = NonNullable<Parameters<typeof compileNodeBundle>[3]>['sdk'];

const parseSdkTargetList = (raw: string | undefined): readonly SdkTarget[] => {
  if (raw === undefined || raw.startsWith('--')) {
    throw new BuildFailure(
      'cli.arguments',
      `Missing target list after --sdk (${SDK_TARGET_USAGE})`,
      2,
    );
  }
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new BuildFailure(
      'cli.arguments',
      `Expected at least one --sdk target (${SDK_TARGET_USAGE})`,
      2,
    );
  }
  return parts.map((part) => {
    const target = SDK_TARGETS.find((candidate) => candidate === part);
    if (target === undefined) {
      throw new BuildFailure(
        'cli.arguments',
        `Unknown --sdk target "${part}"; expected ${SDK_TARGET_USAGE}`,
        2,
      );
    }
    return target;
  });
};

const parseSdkTargets = (args: readonly string[]): ExplicitSdkTargets => {
  const targets = new Set<SdkTarget>();
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] !== '--sdk') continue;
    for (const target of parseSdkTargetList(args[i + 1])) targets.add(target);
    i += 1;
  }
  const [first, ...rest] = targets;
  return first === undefined ? undefined : [first, ...rest];
};

const parseSetFlags = (args: readonly string[]): readonly string[] => {
  const out: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--set') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        throw new BuildFailure('cli.arguments', 'Missing key=value after --set', 2);
      }
      out.push(next);
      i += 1;
    } else if (arg.startsWith('--set=')) {
      out.push(arg.slice('--set='.length));
    }
  }
  return out;
};

const collectBuildPositionals = (args: readonly string[]): readonly string[] => {
  const positional: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--json' || a === '--no-cache' || a === '--strict' || a.startsWith('--set=')) {
      continue;
    }
    if (a === '--sdk' || a === '--set') {
      i += 1;
      continue;
    }
    if (a.startsWith('--')) {
      throw new BuildFailure('cli.arguments', `Unknown option "${a}". ${BUILD_USAGE}`, 2);
    }
    positional.push(a);
  }
  return positional;
};

const parseBuildArgs = (
  args: readonly string[],
): {
  readonly input: string;
  readonly noCache: boolean;
  readonly strict: boolean;
  readonly sdk: ExplicitSdkTargets;
  readonly setValues: readonly string[];
} => {
  const jsonCount = args.filter((a) => a === '--json').length;
  const noCacheCount = args.filter((a) => a === '--no-cache').length;
  const strictCount = args.filter((a) => a === '--strict').length;
  const sdk = parseSdkTargets(args);
  const setValues = parseSetFlags(args);
  const positional = collectBuildPositionals(args);
  if (jsonCount > 1) throw new BuildFailure('cli.arguments', 'Duplicate --json', 2);
  if (noCacheCount > 1) throw new BuildFailure('cli.arguments', 'Duplicate --no-cache', 2);
  if (strictCount > 1) throw new BuildFailure('cli.arguments', 'Duplicate --strict', 2);
  if (positional.length === 0) {
    throw new BuildFailure('cli.arguments', `Missing <input>. ${BUILD_USAGE}`, 2);
  }
  if (positional.length > 1) {
    throw new BuildFailure(
      'cli.arguments',
      `Unexpected argument "${positional[1]}"; build takes one <input>. ${BUILD_USAGE}`,
      2,
    );
  }
  return {
    input: positional[0]!,
    noCache: noCacheCount === 1,
    strict: strictCount === 1,
    sdk,
    setValues,
  };
};

const buildToolchainFingerprint = (executable: string): string =>
  JSON.stringify({
    code: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'),
    node: process.version,
    v8: process.versions.v8,
    platform: os.platform(),
    arch: os.arch(),
  });

/** Executes `ashfox build` in-process using the worker-pooled compiler under output locks and publishes artifacts. */
export const runBuildCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const { input, noCache, strict, sdk, setValues } = parseBuildArgs(args);
  parseEnvSettings(process.env);
  parseSetOverrides(setValues);
  const snapshot = readSnapshot(input);
  const resolvedSettings = resolveCliSettings(process.env, setValues, snapshot.config.settings);
  const settings = hasSettingsOverride(resolvedSettings) ? resolvedSettings : undefined;
  const toolchain = buildToolchainFingerprint(executable);
  const { warnings, ...bundleRest } = await withOutputLocks(snapshot, async () => {
    const bundle = await compileNodeBundle(snapshot, toolchain, signal, {
      noCache,
      sdk,
      ...(settings ? { settings } : {}),
    });
    // Yield once so a signal delivered during in-thread compilation (ASHFOX_JOBS=1)
    // runs its abort listener before outputs are published.
    await yieldToEventLoop();
    if (signal.aborted) throw new BuildFailure('build.cancelled', 'Build cancelled', 130);
    const { warnings: bundleWarnings, ...cleanBundle } = bundle;
    // --strict fails before publishing, so a warned build never replaces outputs.
    assertNoStrictWarnings(bundleWarnings ?? [], strict);
    return { warnings: bundleWarnings, ...(await publishBundle(snapshot, cleanBundle)) };
  });
  writeCliSuccess('build', args, bundleRest, warnings ?? []);
};
