import * as fs from 'node:fs';
import { BuildFailure, checkNodeSnapshot, readSnapshot, verifyCurrent } from '@ashfox/asset-build';
import { hasSettingsOverride } from '@ashfox/engine-core';
import { writeCliResult } from '../diagnostics';
import { CLI_USAGE } from './usage';
import { loadSourceInput, parseObserveArgs } from '../observe/cli';
import { checkWorker } from '../observe/worker';
import { parseEnvSettings } from '../settings/env';

const parseCheckArgs = (args: readonly string[]) => {
  const { flags, source } = parseObserveArgs(args, CLI_USAGE.check.options);
  const target = source.file;
  if (!target) return { mode: 'memory' as const, input: source };
  if (target.endsWith('.png')) {
    throw new BuildFailure(
      'observe.input',
      'PNG inputs are not supported; pass .ashfox or workspace',
      2,
    );
  }
  const noCache = flags.has('--no-cache');
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    if (noCache)
      throw new BuildFailure('cli.arguments', 'Directory verification accepts only --json', 2);
    return { mode: 'directory' as const, target };
  }
  return { mode: 'path' as const, target, noCache };
};

/**
 * Source checks honor validated environment overrides. Directory checks validate the same
 * environment but only verify the existing bundle's receipt and hashes, without recompiling.
 */
export const runCheckCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
  workerEnv?: NodeJS.ProcessEnv,
): Promise<void> => {
  const envSettings = parseEnvSettings(process.env);
  const settings = hasSettingsOverride(envSettings) ? envSettings : undefined;
  const checkArgs = parseCheckArgs(args);
  if (checkArgs.mode === 'directory') {
    writeCliResult('check', true, verifyCurrent(checkArgs.target));
    return;
  }
  const snapshot = checkArgs.mode === 'memory' ? undefined : readSnapshot(checkArgs.target);
  if (checkArgs.mode === 'memory' || !snapshot || snapshot.outputSource) {
    const input = checkArgs.mode === 'memory' ? checkArgs.input : { file: checkArgs.target };
    const { value, warnings } = await checkWorker(
      executable,
      await loadSourceInput(input, signal),
      signal,
      settings,
      workerEnv,
    );
    writeCliResult('check', true, value, warnings);
    return;
  }
  const checked = await checkNodeSnapshot(snapshot, signal, {
    noCache: checkArgs.noCache,
    ...(settings ? { settings } : {}),
  });
  const { warnings, ...result } = checked;
  writeCliResult('check', true, result, warnings ?? []);
};
