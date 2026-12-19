import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  WORKSPACE_CONFIG_FILES,
  checkNodeSnapshot,
  readSnapshot,
  verifyCurrent,
} from '@ashfox/asset-build';
import { hasSettingsOverride } from '@ashfox/engine-core';
import { writeCliResult } from '../diagnostics';
import { parseCheckArgs, runAssetCheck } from '../observe/cli';
import { parseEnvSettings } from '../settings/env';

export const findWorkspaceConfigInDir = (dir: string): string | undefined =>
  WORKSPACE_CONFIG_FILES.map((name) => path.join(dir, name)).find((candidate) =>
    fs.existsSync(candidate),
  );

export const findAncestorWorkspaceConfig = (startDir: string): string | undefined => {
  for (let dir = startDir; ; dir = path.dirname(dir)) {
    const configFile = findWorkspaceConfigInDir(dir);
    if (configFile) return configFile;
    if (fs.existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) return undefined;
  }
};

/**
 * Source checks honor validated environment overrides. Directory checks validate the same
 * environment but only verify the existing bundle's receipt and hashes, without recompiling.
 */
export const runCheckCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const envSettings = parseEnvSettings(process.env);
  const settings = hasSettingsOverride(envSettings) ? envSettings : undefined;
  const checkArgs = parseCheckArgs(args);
  if (checkArgs.mode === 'directory') {
    writeCliResult('check', true, verifyCurrent(checkArgs.target));
    return;
  }
  if (
    checkArgs.mode === 'memory' ||
    (checkArgs.target.endsWith('.ashfox') &&
      !findAncestorWorkspaceConfig(path.dirname(fs.realpathSync(checkArgs.target))))
  ) {
    const input = checkArgs.mode === 'memory' ? checkArgs.input : { file: checkArgs.target };
    const { value, warnings } = await runAssetCheck(input, executable, signal, settings);
    writeCliResult('check', true, value, warnings);
    return;
  }
  const snapshot = readSnapshot(checkArgs.target);
  const checked = await checkNodeSnapshot(snapshot, signal, {
    noCache: checkArgs.noCache,
    ...(settings ? { settings } : {}),
  });
  const { warnings, ...result } = checked;
  writeCliResult('check', true, result, warnings ?? []);
};
