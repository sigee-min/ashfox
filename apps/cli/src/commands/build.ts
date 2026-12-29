import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  buildRegionalWorld,
  BuildFailure,
  compileNodeBundle,
  publishBundle,
  readSnapshot,
  withOutputLocks,
  type FailureDiagnostic,
  type Snapshot,
} from '@ashfox/asset-build';
import {
  hasSettingsOverride,
  inspectNativeSource,
  SDK_TARGETS,
  type SdkTarget,
} from '@ashfox/engine-core';
import { writeCliSuccess } from '../diagnostics';
import { parseCliSettings } from '../settings/env';
import { parseCliArgs } from './args';
import { CLI_USAGE } from './usage';

const BUILD_USAGE = `Usage: ashfox ${CLI_USAGE.build.synopsis}`;
const SDK_TARGET_USAGE = SDK_TARGETS.join('|');

const assertNoStrictWarnings = (warnings: readonly FailureDiagnostic[], strict: boolean): void => {
  if (!strict || warnings.length === 0) return;
  throw new BuildFailure(
    'cli.strict',
    `${warnings.length} warning(s) are errors under --strict`,
    3,
    warnings.map((w) => ({ ...w, severity: 'error' as const })),
  );
};

const readSdkTargets = (
  rawValues: readonly string[],
): readonly [SdkTarget, ...SdkTarget[]] | undefined => {
  if (rawValues.length === 0) return undefined;
  const targets = new Set<SdkTarget>();
  for (const raw of rawValues) {
    const parts = raw
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0)
      throw new BuildFailure(
        'cli.arguments',
        `Expected at least one --sdk target (${SDK_TARGET_USAGE})`,
        2,
      );
    for (const part of parts) {
      const target = SDK_TARGETS.find((c) => c === part);
      if (target === undefined)
        throw new BuildFailure(
          'cli.arguments',
          `Unknown --sdk target "${part}"; expected ${SDK_TARGET_USAGE}`,
          2,
        );
      targets.add(target);
    }
  }
  const [first, ...rest] = targets;
  return first === undefined ? undefined : [first, ...rest];
};

const parseBuildArgs = (args: readonly string[]) => {
  const { flags, lists, positionals } = parseCliArgs(args, {
    options: {
      '--json': 'b',
      '--no-cache': 'b',
      '--strict': 'b',
      '--sdk': 's*e',
      '--set': 's*=',
    },
    onUnknown: (flag) => `Unknown option "${flag}". ${BUILD_USAGE}`,
    onMissing: (flag) =>
      flag === '--sdk'
        ? `Missing target list after --sdk (${SDK_TARGET_USAGE})`
        : 'Missing key=value after --set',
  });
  if (positionals.length === 0)
    throw new BuildFailure('cli.arguments', `Missing <input>. ${BUILD_USAGE}`, 2);
  if (positionals.length > 1)
    throw new BuildFailure(
      'cli.arguments',
      `Unexpected argument "${positionals[1]}"; build takes one <input>. ${BUILD_USAGE}`,
      2,
    );
  return {
    input: positionals[0]!,
    json: flags.has('--json'),
    noCache: flags.has('--no-cache'),
    strict: flags.has('--strict'),
    sdk: readSdkTargets(lists['--sdk'] ?? []),
    setValues: lists['--set'] ?? [],
  };
};

const toolchainOf = (executable: string): string =>
  JSON.stringify({
    code: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'),
    node: process.version,
    v8: process.versions.v8,
    platform: os.platform(),
    arch: os.arch(),
  });

/** A build of one world file publishes its generation; no bundle is made around it. */
const isWorldFile = (snapshot: Snapshot): boolean => {
  const file = path.relative(snapshot.root, snapshot.input).split(path.sep).join('/');
  const source = snapshot.files.find((entry) => entry.path === file)?.source;
  return source !== undefined && inspectNativeSource(source, file).kind === 'world';
};

/** Executes `ashfox build` in-process using the worker-pooled compiler under output locks and publishes artifacts. */
export const runBuildCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const { input, json, noCache, strict, sdk, setValues } = parseBuildArgs(args);
  const parsedSettings = parseCliSettings(process.env, setValues);
  const settings = hasSettingsOverride(parsedSettings) ? parsedSettings : undefined;
  const snapshot = readSnapshot(input);
  const toolchain = toolchainOf(executable);
  if (!sdk && input.endsWith('.ashfox') && isWorldFile(snapshot)) {
    const { warnings, ...result } = await withOutputLocks(snapshot, () =>
      buildRegionalWorld(
        snapshot,
        toolchain,
        signal,
        { noCache, ...(settings ? { settings } : {}) },
        (found) => assertNoStrictWarnings(found, strict),
      ),
    );
    writeCliSuccess('build', json, result, warnings);
    return;
  }
  const bundleRest = await withOutputLocks(snapshot, () =>
    publishBundle(
      snapshot,
      async (stageAudio) => {
        const bundle = await compileNodeBundle(snapshot, toolchain, signal, {
          noCache,
          stageAudio,
          sdk,
          ...(settings ? { settings } : {}),
        });
        // Yield once so a signal delivered during in-thread compilation (ASHFOX_JOBS=1)
        // runs its abort listener before outputs are published.
        await yieldToEventLoop();
        if (signal.aborted) throw new BuildFailure('build.cancelled', 'Build cancelled', 130);

        // --strict fails before publishing, so a warned build never replaces outputs.
        assertNoStrictWarnings(bundle.warnings ?? [], strict);
        return bundle;
      },
      { signal },
    ),
  );
  const { warnings, ...result } = bundleRest;
  writeCliSuccess('build', json, result, warnings ?? []);
};
