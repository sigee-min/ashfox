/**
 * Single authority for verb usage: per-verb `--help`, the top-level command list, doctor's
 * `usage` string, and the docs/guides/cli.md command table (checked by the docs test).
 */
export type CliVerb = 'init' | 'doctor' | 'check' | 'render' | 'build' | 'dev' | 'library' | 'docs';

interface VerbOption {
  readonly flag: string;
  readonly description: string;
}

interface VerbUsage {
  readonly synopsis: string;
  readonly summary: string;
  readonly options: readonly VerbOption[];
}

const JSON_OPTION: VerbOption = {
  flag: '--json',
  description: 'Write the ashfox-cli-result JSON envelope',
};
const NO_CACHE: VerbOption = {
  flag: '--no-cache',
  description: 'Ignore the on-disk compile cache',
};
const SINGLE_ASSET: readonly VerbOption[] = [
  { flag: '--stdin', description: 'Read the .ashfox source from stdin' },
  { flag: '--input-json', description: 'Read a JSON {source, name} payload from stdin' },
  { flag: '--name <name>', description: 'Logical file name for stdin sources' },
];

export const CLI_USAGE: Readonly<Record<CliVerb, VerbUsage>> = Object.freeze({
  init: {
    synopsis: 'init <new-folder> [--json]',
    summary: 'Create a grouped asset project offline',
    options: [JSON_OPTION],
  },
  doctor: {
    synopsis: 'doctor [--json]',
    summary: 'Check runtime readiness and machine-readable contract',
    options: [JSON_OPTION],
  },
  check: {
    synopsis: 'check <input> [--json] [--no-cache] [--stdin] [--input-json] [--name <name>]',
    summary: 'Validate sources/builds, inspect structure, and run quality audit',
    options: [JSON_OPTION, NO_CACHE, ...SINGLE_ASSET],
  },
  render: {
    synopsis:
      'render <input> [--view <name>] [--output <file>] [--stdin] [--input-json] [--name <name>]',
    summary: 'Render declared PNG/GIF preview views',
    options: [
      { flag: '--view <name>', description: 'Declared preview block to render (default: default)' },
      { flag: '--output <file>', description: 'Write media to a new file instead of stdout' },
      ...SINGLE_ASSET,
    ],
  },
  build: {
    synopsis:
      'build <input> [--json] [--no-cache] [--strict] [--bindings ts|cs|gd] [--sdk three|unity|godot] [--set <key=value>]',
    summary: 'Build source/workspace outputs declared in source or config',
    options: [
      JSON_OPTION,
      NO_CACHE,
      { flag: '--strict', description: 'Turn build warnings into quality-gate errors' },
      { flag: '--bindings ts|cs|gd', description: 'Generate typed hook bindings' },
      { flag: '--sdk three|unity|godot', description: 'Generate runtime SDK adapters' },
      {
        flag: '--set <key=value>',
        description: 'Override settings (section.key=value, repeatable)',
      },
    ],
  },
  dev: {
    synopsis: 'dev <input> [--port 4173] [--no-open]',
    summary: 'Start live incremental watch server + Three.js viewer',
    options: [
      { flag: '--port <n>', description: 'Server port, 0..65535 (default 4173)' },
      { flag: '--no-open', description: 'Do not open a browser' },
    ],
  },
  library: {
    synopsis: 'library <command> [args] [--json]',
    summary: 'Browse, search, inspect, or eject built-in std library modules',
    options: [
      JSON_OPTION,
      { flag: '--domain <d> / --kind <k> / --limit <n>', description: 'Filter search results' },
      { flag: '--to <dir> / --force', description: 'Eject destination and overwrite policy' },
    ],
  },
  docs: {
    synopsis: 'docs [topic] [--json]',
    summary: 'List documentation topics or print offline Markdown reference',
    options: [JSON_OPTION],
  },
});

export const CLI_VERBS = Object.freeze(Object.keys(CLI_USAGE) as CliVerb[]);

export const isCliVerb = (value: string | undefined): value is CliVerb =>
  value !== undefined && Object.hasOwn(CLI_USAGE, value);

/** Human help for one verb, printed by `ashfox <verb> --help` and `ashfox help <verb>`. */
export const formatVerbHelp = (verb: CliVerb): string => {
  const usage = CLI_USAGE[verb];
  const width = Math.max(...usage.options.map((o) => o.flag.length));
  const options = usage.options.map((o) => `  ${o.flag.padEnd(width)}  ${o.description}`);
  return [
    `Usage: ashfox ${usage.synopsis}`,
    '',
    usage.summary,
    '',
    'Options:',
    ...options,
    '',
  ].join('\n');
};

/** One-line usage summary of every verb (doctor `usage`). */
export const usageSummary = (): string =>
  CLI_VERBS.map((verb) => `ashfox ${CLI_USAGE[verb].synopsis}`).join('; ');

/** Command list for top-level help. */
export const commandList = (): string =>
  CLI_VERBS.map((verb) => `  ${CLI_USAGE[verb].synopsis}\n      ${CLI_USAGE[verb].summary}`).join(
    '\n',
  );
