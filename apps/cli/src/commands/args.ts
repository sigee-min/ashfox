import { BuildFailure } from '@ashfox/asset-build';

/** Option spec: `'b'`/`'s'` (bool/string), `'*'` repeatable, `'='` inline `=val`, `'e'` allow empty. */
export type CliOptionSpec = 'b' | 'b*' | 's' | 's*' | 's*=' | 's*e' | 'se';

/** The parser reads only the token rule of a catalog row. */
export type CliOptionRules<T extends string> = Readonly<
  Record<T, { readonly parse: CliOptionSpec }>
>;

interface ParseOptions<T extends string> {
  readonly options: CliOptionRules<T>;
  readonly startIndex?: number;
  readonly code?: string;
  readonly exitCode?: number;
  readonly nodeStyle?: boolean;
  readonly onUnknown?: (flag: string, next: string | undefined) => string;
  readonly onDuplicate?: (flag: string) => string;
  readonly onMissing?: (flag: string) => string;
}

const matchOption = <T extends string>(
  arg: string,
  options: CliOptionRules<T>,
  nodeStyle: boolean,
) => {
  if (Object.hasOwn(options, arg)) return { name: arg as T, spec: options[arg as T].parse };
  const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
  const head = eq > 2 ? arg.slice(0, eq) : '';
  if (!head || !Object.hasOwn(options, head)) return undefined;
  const spec = options[head as T].parse;
  return spec[0] === 's' && (spec.includes('=') || nodeStyle)
    ? { name: head as T, spec, inlineVal: arg.slice(eq + 1) }
    : undefined;
};

const isFlagToken = (arg: string, nodeStyle: boolean): boolean =>
  nodeStyle ? arg.startsWith('-') && arg.length > 1 : arg.startsWith('--');

const isMissing = (raw: string | undefined, spec: CliOptionSpec, nodeStyle: boolean): boolean =>
  raw === undefined || (!nodeStyle && (raw.startsWith('--') || (!spec.includes('e') && !raw)));

const unknownMessage = (flag: string, nodeStyle: boolean): string =>
  nodeStyle
    ? `Unknown option '${flag}'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "${flag}"`
    : `Unknown option "${flag}"`;

const missingMessage = (flag: string, nodeStyle: boolean): string =>
  nodeStyle ? `Option '${flag} <value>' argument missing` : `Missing value after ${flag}`;

/** Single canonical argument parser shared by all CLI commands. */
export const parseCliArgs = <T extends string>(
  args: readonly string[],
  config: ParseOptions<T>,
) => {
  const {
    options,
    startIndex = 1,
    code = 'cli.arguments',
    exitCode = 2,
    nodeStyle = false,
  } = config;
  const fail = (message: string): never => {
    throw new BuildFailure(code, message, exitCode);
  };
  const flags = new Set<T>();
  const values: Partial<Record<T, string>> = {};
  const lists: Partial<Record<T, string[]>> = {};
  const positionals: string[] = [];

  for (let i = startIndex; i < args.length; i += 1) {
    const arg = args[i]!;
    if (nodeStyle && arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!isFlagToken(arg, nodeStyle)) {
      positionals.push(arg);
      continue;
    }
    const matched = matchOption(arg, options, nodeStyle);
    if (!matched) fail(config.onUnknown?.(arg, args[i + 1]) ?? unknownMessage(arg, nodeStyle));
    const { name, spec, inlineVal } = matched!;
    if (!spec.includes('*') && flags.has(name))
      fail(config.onDuplicate?.(name) ?? `Duplicate ${name}`);
    flags.add(name);
    if (spec[0] !== 's') continue;
    const raw = inlineVal ?? args[++i];
    if (inlineVal === undefined && isMissing(raw, spec, nodeStyle)) {
      fail(config.onMissing?.(name) ?? missingMessage(name, nodeStyle));
    }
    values[name] = raw!;
    if (spec.includes('*')) (lists[name] ??= []).push(raw!);
  }
  return { flags: flags as ReadonlySet<T>, values, lists, positionals };
};
