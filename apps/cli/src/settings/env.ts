import { BuildFailure } from '@ashfox/asset-build';
import {
  SETTINGS_DESCRIPTORS,
  SettingsInputError,
  hasSettingsOverride,
  mergeSettingsOverrides,
  validateSettingsLayer,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core';

const DESCRIPTOR_BY_ENV = new Map(SETTINGS_DESCRIPTORS.map((d) => [d.envVar, d]));
const DESCRIPTOR_BY_PATH = new Map(SETTINGS_DESCRIPTORS.map((d) => [d.path, d]));
const ENV_PREFIXES = [
  ...new Set(SETTINGS_DESCRIPTORS.map((d) => `ASHFOX_${d.path.split('.')[0]!.toUpperCase()}_`)),
];
const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;

const parseScalarValue = (raw: string): unknown =>
  raw === 'true' ? true : raw === 'false' ? false : NUMBER_RE.test(raw) ? Number(raw) : raw;

const withSettingsDiagnostic = <T>(validate: () => T): T => {
  try {
    return validate();
  } catch (error) {
    if (error instanceof SettingsInputError)
      throw new BuildFailure('cli.settings', error.message, 2);
    throw error;
  }
};

const assignDraftPath = (draft: Record<string, unknown>, path: string, value: unknown): void => {
  const segments = path.split('.');
  let target = draft;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    if (!Object.hasOwn(target, seg)) {
      target[seg] = Object.create(null) as Record<string, unknown>;
    }
    target = target[seg] as Record<string, unknown>;
  }
  target[segments[segments.length - 1]!] = value;
};

/** Parses `ASHFOX_*` settings env vars into a validated override layer. */
export const parseEnvSettings = (
  env: Readonly<Record<string, string | undefined>>,
): AshfoxSettingsOverride => {
  const draft = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(env)) {
    const raw = env[key];
    if (raw === undefined || !ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    const desc = DESCRIPTOR_BY_ENV.get(key);
    if (!desc)
      throw new BuildFailure('cli.settings', `Unknown settings environment variable "${key}"`, 2);
    assignDraftPath(draft, desc.path, parseScalarValue(raw));
  }
  return withSettingsDiagnostic(() => validateSettingsLayer(draft, 'env'));
};

/** Parses repeatable `--set section.key=value` entries into a validated settings layer. */
export const parseSetOverrides = (entries: readonly string[]): AshfoxSettingsOverride => {
  const draft = Object.create(null) as Record<string, unknown>;
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq <= 0)
      throw new BuildFailure(
        'cli.settings',
        `Invalid --set override "${entry}"; expected section.key=value`,
        2,
      );
    const path = entry.slice(0, eq);
    const desc = DESCRIPTOR_BY_PATH.get(path);
    if (!desc)
      throw new BuildFailure(
        'cli.settings',
        `Unknown --set key "${path}"; expected a registered section.key`,
        2,
      );
    const value = withSettingsDiagnostic(() =>
      desc.validate(
        parseScalarValue(entry.slice(eq + 1)),
        '--set',
        `/${path.replaceAll('.', '/')}`,
      ),
    );
    assignDraftPath(draft, desc.path, value);
  }
  return withSettingsDiagnostic(() => validateSettingsLayer(draft, '--set'));
};

export { hasSettingsOverride };

/** Resolves effective settings overrides in precedence order: workspace < `ASHFOX_*` env < `--set`. */
export const resolveCliSettings = (
  env: Readonly<Record<string, string | undefined>>,
  setEntries: readonly string[],
  workspaceSettings?: AshfoxSettingsOverride,
): AshfoxSettingsOverride =>
  mergeSettingsOverrides(workspaceSettings, parseEnvSettings(env), parseSetOverrides(setEntries));
