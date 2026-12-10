import * as fs from 'node:fs';
import * as path from 'node:path';
import { checkNodeSnapshot, readSnapshot, verifyCurrent } from '@ashfox/asset-build';
import { hasSettingsOverride } from '@ashfox/engine-core';
import { writeCliResult } from '../diagnostics';
import { parseCheckArgs, runAssetCheck } from '../observe/cli';
import { parseEnvSettings } from '../settings/env';

const hasAncestorWorkspace = (file: string): boolean => {
  let directory = path.dirname(fs.realpathSync(file));
  while (true) {
    if (
      fs.existsSync(path.join(directory, '.ashfoxworkspace')) ||
      fs.existsSync(path.join(directory, '.ashfoxworkspace.mjs'))
    )
      return true;
    if (fs.existsSync(path.join(directory, '.git')) || path.dirname(directory) === directory)
      return false;
    directory = path.dirname(directory);
  }
};

/** Executes `ashfox check` across directory verification, single-asset, and workspace modes. */
export const runCheckCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const envSettings = parseEnvSettings(process.env);
  const checkArgs = parseCheckArgs(args);
  if (checkArgs.mode === 'directory') {
    writeCliResult('check', true, verifyCurrent(checkArgs.target));
    return;
  }
  if (
    checkArgs.mode === 'memory' ||
    (checkArgs.target.endsWith('.ashfox') && !hasAncestorWorkspace(checkArgs.target))
  ) {
    const input = checkArgs.mode === 'memory' ? checkArgs.input : { file: checkArgs.target };
    const { value, warnings } = await runAssetCheck(input, executable, signal);
    writeCliResult('check', true, value, warnings);
    return;
  }
  const snapshot = readSnapshot(checkArgs.target);
  const checked = await checkNodeSnapshot(snapshot, signal, {
    noCache: checkArgs.noCache,
    ...(hasSettingsOverride(envSettings) ? { settings: envSettings } : {}),
  });
  const { warnings, ...result } = checked;
  writeCliResult('check', true, result, warnings ?? []);
};
