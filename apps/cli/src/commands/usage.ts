/**
 * Single authority for verb usage: per-verb `--help`, the top-level command list, doctor's
 * `usage` string, and the docs/guides/cli.md command table (checked by the docs test).
 */
export type CliVerb =
  | 'init'
  | 'doctor'
  | 'check'
  | 'render'
  | 'bake'
  | 'build'
  | 'dev'
  | 'library'
  | 'docs'
  | 'skills'
  | 'upgrade'
  | 'install-direct';

interface VerbOption {
  readonly flag: string;
  readonly description: string;
}

interface VerbUsage {
  readonly synopsis: string;
  readonly summary: string;
  readonly options: readonly VerbOption[];
}

export type LibraryAction = 'namespaces' | 'list' | 'catalog' | 'show' | 'eject' | 'search';

export type LibraryOptionFlag =
  '--json' | '--domain' | '--kind' | '--limit' | '--workspace' | '--to' | '--force';

interface LibraryOptionSpec {
  readonly syntax: string;
  readonly description: string;
  readonly repeatable?: true;
}

interface LibraryActionSpec {
  readonly usage: string;
  readonly options: readonly LibraryOptionFlag[];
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
  {
    flag: '--input-json',
    description: 'Read JSON {source, name, libraries?, files?} or {file} from stdin',
  },
  { flag: '--name <name>', description: 'Logical file name for stdin sources' },
];

export const LIBRARY_OPTIONS: Readonly<Record<LibraryOptionFlag, LibraryOptionSpec>> =
  Object.freeze({
    '--json': { syntax: JSON_OPTION.flag, description: JSON_OPTION.description },
    '--domain': { syntax: '--domain <d>', description: 'Filter search results by domain (search)' },
    '--kind': {
      syntax: '--kind <k>',
      description: 'Filter search results by export kind (search)',
    },
    '--limit': { syntax: '--limit <n>', description: 'Maximum search matches to return (search)' },
    '--workspace': {
      syntax: '--workspace <path>',
      description: 'Resolve workspace imports in catalog output (catalog, repeatable)',
      repeatable: true,
    },
    '--to': {
      syntax: '--to <dir>',
      description: 'Eject destination directory (eject, default: assets/module)',
    },
    '--force': { syntax: '--force', description: 'Overwrite an existing ejected file (eject)' },
  });

export const LIBRARY_ACTIONS: Readonly<Record<LibraryAction, LibraryActionSpec>> = Object.freeze({
  namespaces: {
    usage: 'ashfox library list [--json]',
    options: ['--json'],
  },
  search: {
    usage: 'ashfox library [ns] search <query> [--domain <d>] [--kind <k>] [--limit <n>] [--json]',
    options: ['--domain', '--kind', '--limit', '--json'],
  },
  list: {
    usage: 'ashfox library <ns> list [prefix] [--json]',
    options: ['--json'],
  },
  catalog: {
    usage: 'catalog [--workspace <path>] [--json]',
    options: ['--workspace', '--json'],
  },
  show: {
    usage: 'show <module> [--json]',
    options: ['--json'],
  },
  eject: {
    usage: 'eject <module> [--to <dir>] [--force] [--json]',
    options: ['--to', '--force', '--json'],
  },
});

const deriveLibraryHelpOptions = (): readonly VerbOption[] => {
  const seen = new Set<LibraryOptionFlag>();
  const options: VerbOption[] = [];
  for (const action of Object.values(LIBRARY_ACTIONS)) {
    for (const flag of action.options) {
      if (seen.has(flag)) continue;
      seen.add(flag);
      const spec = LIBRARY_OPTIONS[flag];
      options.push({ flag: spec.syntax, description: spec.description });
    }
  }
  return options;
};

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
      'render <input> [--view <name> ...] [--camera <preset>] [--camera-set key=value] [--look <preset>] [--quality <tier>] [--output <file-or-dir>] [--stdin] [--input-json] [--name <name>]',
    summary: 'Render declared PNG/GIF preview views',
    options: [
      {
        flag: '--view <name>',
        description: 'Declared preview block (default: default; repeatable for worlds only)',
      },
      {
        flag: '--camera <preset>',
        description: 'Override the 3D world preview camera preset',
      },
      {
        flag: '--camera-set key=value',
        description: 'Override fov, focus or ev (repeatable)',
      },
      { flag: '--look <preset>', description: 'Override the 3D preview lighting preset' },
      {
        flag: '--quality <tier>',
        description: 'Override the 3D preview quality tier (default: high)',
      },
      {
        flag: '--output <file-or-dir>',
        description:
          'One view: new file instead of stdout; several views: required directory of <view>.png files',
      },
      ...SINGLE_ASSET,
    ],
  },
  bake: {
    synopsis: 'bake <model> <options>',
    summary: 'Bake an authored model clip into a directional game sprite atlas',
    options: [
      { flag: '--clip <id>', description: 'Authored model clip' },
      {
        flag: '--ticks <0,...> --rate <ticks-per-second>',
        description: 'Increasing sample ticks. The rate must represent all cue times exactly',
      },
      {
        flag: '--camera <azimuth,elevation> --directions <4|8>',
        description: 'Degrees from +Z toward +X, then above the ground',
      },
      {
        flag: '--scale <pixels-per-voxel> --canvas <width,height>',
        description: 'Fixed orthographic framing',
      },
      { flag: '--anchor <x,y>', description: 'Source pixel coordinates of the ground origin' },
      {
        flag: '--palette <#rrggbb,...>',
        description: 'Dark-to-light ramp, first colour reserved for the outline',
      },
      { flag: '--no-outline', description: 'Use the entire ramp for shading' },
      {
        flag: '--sprite <file>',
        description: 'Pack a native sprite alongside the model (repeatable)',
      },
      { flag: '--output <directory>', description: 'New game pack directory' },
    ],
  },
  build: {
    synopsis:
      'build <input> [--json] [--no-cache] [--strict] [--sdk three|bevy] [--set <key=value>]',
    summary: 'Build source/workspace outputs declared in source or config',
    options: [
      JSON_OPTION,
      NO_CACHE,
      { flag: '--strict', description: 'Turn build warnings into quality-gate errors' },
      {
        flag: '--sdk three|bevy',
        description: 'Generate runtime SDK adapters and typed hook schemas',
      },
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
    summary: 'Browse, catalog, search, inspect, or eject built-in std library modules',
    options: deriveLibraryHelpOptions(),
  },
  upgrade: {
    synopsis: 'upgrade [--check | --version <tag>]',
    summary: 'Upgrade a direct installation to the latest stable release',
    options: [
      {
        flag: '--check',
        description: 'Compare versions without downloading assets or writing files',
      },
      {
        flag: '--version <tag>',
        description: 'Select an exact release, including rollback or prerelease',
      },
    ],
  },
  'install-direct': {
    synopsis: 'install-direct --version <tag>',
    summary: 'Create a private direct installation from an immutable release',
    options: [{ flag: '--version <tag>', description: 'Select a published tag such as v2.1.0' }],
  },
  skills: {
    synopsis: 'skills [show ashfox | install ashfox --client <id> --scope project|user] [--json]',
    summary: 'List bundled skills and clients, read Markdown or install locally',
    options: [
      JSON_OPTION,
      { flag: '--client <id>', description: 'Select a client listed by ashfox skills' },
      {
        flag: '--scope project|user',
        description: 'Install under the working directory or user home',
      },
      { flag: '--replace', description: 'Replace an unmodified managed installation' },
    ],
  },
  docs: {
    synopsis: 'docs [topic] [--json]',
    summary: 'List topics, read Markdown or query schema [name] --json',
    options: [
      JSON_OPTION,
      { flag: 'export --out <directory>', description: 'Write all public guides for offline use' },
      { flag: '--card <kind>', description: 'Print a compact grammar card with docs schema' },
    ],
  },
});

export const CLI_VERBS = Object.freeze(Object.keys(CLI_USAGE) as CliVerb[]);

export const isCliVerb = (value: string | undefined): value is CliVerb =>
  value !== undefined && Object.hasOwn(CLI_USAGE, value);

export const isHelpOrVersion = (command: string): boolean =>
  ['help', '--help', '-h', '--version'].includes(command);

export const isOnboardingCommand = (command: string): boolean =>
  isHelpOrVersion(command) || command === 'doctor' || command === 'init';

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
