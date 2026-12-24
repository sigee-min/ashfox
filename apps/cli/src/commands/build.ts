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
  type Snapshot,
} from '@ashfox/asset-build';
import {
  hasSettingsOverride,
  inspectNativeSource,
  SDK_TARGETS,
  type SdkTarget,
} from '@ashfox/engine-core';
import { assertNoStrictWarnings, writeCliSuccess } from '../diagnostics';
import { parseCliSettings } from '../settings/env';
import { CLI_USAGE } from './usage';

const BUILD_USAGE = `Usage: ashfox ${CLI_USAGE.build.synopsis}`;
const SDK_TARGET_USAGE = SDK_TARGETS.join('|');

const readSdkTargets = (raw: string | undefined, targets: Set<SdkTarget>): void => {
  if (raw === undefined || raw.startsWith('--'))
    throw new BuildFailure(
      'cli.arguments',
      `Missing target list after --sdk (${SDK_TARGET_USAGE})`,
      2,
    );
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
};

const parseBuildArgs = (args: readonly string[]) => {
  let json = false;
  let noCache = false;
  let strict = false;
  const targets = new Set<SdkTarget>();
  const setValues: string[] = [];
  const positional: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') {
      if (json) throw new BuildFailure('cli.arguments', 'Duplicate --json', 2);
      json = true;
    } else if (arg === '--no-cache') {
      if (noCache) throw new BuildFailure('cli.arguments', 'Duplicate --no-cache', 2);
      noCache = true;
    } else if (arg === '--strict') {
      if (strict) throw new BuildFailure('cli.arguments', 'Duplicate --strict', 2);
      strict = true;
    } else if (arg === '--sdk') {
      readSdkTargets(args[++i], targets);
    } else if (arg === '--set') {
      const next = args[++i];
      if (!next || next.startsWith('--'))
        throw new BuildFailure('cli.arguments', 'Missing key=value after --set', 2);
      setValues.push(next);
    } else if (arg.startsWith('--set=')) {
      setValues.push(arg.slice('--set='.length));
    } else if (arg.startsWith('--')) {
      throw new BuildFailure('cli.arguments', `Unknown option "${arg}". ${BUILD_USAGE}`, 2);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length === 0)
    throw new BuildFailure('cli.arguments', `Missing <input>. ${BUILD_USAGE}`, 2);
  if (positional.length > 1)
    throw new BuildFailure(
      'cli.arguments',
      `Unexpected argument "${positional[1]}"; build takes one <input>. ${BUILD_USAGE}`,
      2,
    );
  const [first, ...rest] = targets;
  return {
    input: positional[0]!,
    noCache,
    strict,
    sdk: first === undefined ? undefined : ([first, ...rest] as const),
    setValues,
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
  const { input, noCache, strict, sdk, setValues } = parseBuildArgs(args);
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
    writeCliSuccess('build', args, result, warnings);
    return;
  }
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
