import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { BuildFailure, publishBundle, readSnapshot, withOutputLocks } from '@ashfox/asset-build';
import { SDK_TARGETS, type HookBindingTarget, type SdkTarget } from '@ashfox/engine-core';
import { assertNoStrictWarnings, writeCliSuccess } from '../diagnostics';
import { runWorker } from '../worker';
import { CLI_USAGE } from './usage';

const BUILD_USAGE = `Usage: ashfox ${CLI_USAGE.build.synopsis}`;
const VALID_BINDING_TARGETS = new Set<string>(['ts', 'cs', 'gd']);
const VALID_SDK_TARGETS = new Set<string>(SDK_TARGETS);

const parseTargetListValue = <T extends string>(
  raw: string | undefined,
  flag: string,
  valid: ReadonlySet<string>,
  expected: string,
  out: Set<T>,
): void => {
  if (!raw || raw.startsWith('--')) {
    throw new BuildFailure('cli.arguments', `Missing target list after ${flag} (${expected})`, 2);
  }
  for (const part of raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (!valid.has(part)) {
      throw new BuildFailure(
        'cli.arguments',
        `Unknown ${flag} target "${part}"; expected ${expected}`,
        2,
      );
    }
    out.add(part as T);
  }
};

const parseTargetListFlag = <T extends string>(
  args: readonly string[],
  flag: string,
  valid: ReadonlySet<string>,
  expected: string,
): readonly T[] => {
  const out = new Set<T>();
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] !== flag) continue;
    parseTargetListValue(args[i + 1], flag, valid, expected, out);
    i += 1;
  }
  return [...out];
};

const parseBuildArgs = (
  args: readonly string[],
): {
  readonly input: string;
  readonly noCache: boolean;
  readonly strict: boolean;
  readonly bindings: readonly HookBindingTarget[];
  readonly sdk: readonly SdkTarget[];
} => {
  const jsonCount = args.filter((a) => a === '--json').length;
  const noCacheCount = args.filter((a) => a === '--no-cache').length;
  const strictCount = args.filter((a) => a === '--strict').length;
  const bindings = parseTargetListFlag<HookBindingTarget>(
    args,
    '--bindings',
    VALID_BINDING_TARGETS,
    'ts|cs|gd',
  );
  const sdk = parseTargetListFlag<SdkTarget>(args, '--sdk', VALID_SDK_TARGETS, 'three|unity|godot');
  const positional: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--json' || a === '--no-cache' || a === '--strict') continue;
    if (a === '--bindings' || a === '--sdk') {
      i += 1;
      continue;
    }
    if (a.startsWith('--')) {
      throw new BuildFailure('cli.arguments', `Unknown option "${a}". ${BUILD_USAGE}`, 2);
    }
    positional.push(a);
  }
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
    bindings,
    sdk,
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

/** Executes `ashfox build` inside a worker thread under output locks and publishes artifacts. */
export const runBuildCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const { input, noCache, strict, bindings, sdk } = parseBuildArgs(args);
  const snapshot = readSnapshot(input);
  const toolchain = buildToolchainFingerprint(executable);
  const { warnings, ...bundleRest } = await withOutputLocks(snapshot, async () => {
    const bundle = await runWorker(executable, snapshot, toolchain, signal, noCache, bindings, sdk);
    if (!('bundleHash' in bundle)) throw new BuildFailure('build.worker', 'Missing bundle', 3);
    if (signal.aborted) throw new BuildFailure('build.cancelled', 'Build cancelled', 130);
    const { warnings: bundleWarnings, ...cleanBundle } = bundle;
    // --strict fails before publishing, so a warned build never replaces outputs.
    assertNoStrictWarnings(bundleWarnings ?? [], strict);
    return { warnings: bundleWarnings, ...(await publishBundle(snapshot, cleanBundle)) };
  });
  writeCliSuccess('build', args, bundleRest, warnings ?? []);
};
