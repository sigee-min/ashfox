import type { CliOptionSpec } from './args';

/**
 * The one catalog of CLI options. The parser, `--help`, the top-level command list and doctor's
 * `usage` string all read these rows; docs/guides/cli.md repeats the usage lines by hand.
 */
interface CliOption {
  /** Token rule; the direct-install verbs match whole argument forms instead. */
  readonly parse?: CliOptionSpec;
  /** The help line. Without one the flag is hidden or named in a neighbour's value. */
  readonly help?: readonly [text: string, value?: string];
  /** The value on the usage line, when help words it differently. */
  readonly usage?: string;
  /** The subcommand that owns the flag, written before it in help. */
  readonly command?: string;
}

type CliOptions = Readonly<Record<string, CliOption>>;

interface VerbUsage {
  /** Positional arguments; the usage line continues with every option of the verb. */
  readonly input?: string;
  /** The whole usage line after the verb, where it is not simply input and options. */
  readonly synopsis?: string;
  readonly summary: string;
  readonly options: CliOptions;
  /** Options of `docs schema`, which parses its own arguments. */
  readonly schema?: CliOptions;
}

const JSON_OPTION = {
  '--json': { parse: 'b', help: ['Write the ashfox-cli-result JSON envelope'] },
} as const satisfies CliOptions;
const NO_CACHE = {
  '--no-cache': { parse: 'b', help: ['Ignore the on-disk compile cache'] },
} as const satisfies CliOptions;
/** One source: a file, stdin text or a JSON graph on stdin. */
const SOURCE_OPTIONS = {
  '--stdin': { parse: 'b', help: ['Read the .ashfox source from stdin'] },
  '--input-json': {
    parse: 'b',
    help: ['Read JSON {source, name, libraries?, files?} or {file} from stdin'],
  },
  '--name': { parse: 'se', help: ['Logical file name for stdin sources', '<name>'] },
} as const satisfies CliOptions;

export const CLI_USAGE = Object.freeze({
  init: {
    input: '<new-folder>',
    summary: 'Create a grouped asset project offline',
    options: JSON_OPTION,
  },
  doctor: {
    summary: 'Check runtime readiness and machine-readable contract',
    options: JSON_OPTION,
  },
  check: {
    input: '<input>',
    summary: 'Validate sources/builds, inspect structure, and run quality audit',
    options: { ...JSON_OPTION, ...NO_CACHE, ...SOURCE_OPTIONS },
  },
  render: {
    input: '<input>',
    summary: 'Render declared PNG/GIF preview views',
    options: {
      '--view': {
        parse: 's*e',
        usage: '<name> ...',
        help: ['Declared preview block (default: default; repeatable for worlds only)', '<name>'],
      },
      '--camera': {
        parse: 'se',
        help: ['Override the 3D world preview camera preset', '<preset>'],
      },
      '--camera-set': {
        parse: 's*e',
        help: ['Override fov, focus or ev (repeatable)', 'key=value'],
      },
      '--look': { parse: 'se', help: ['Override the 3D preview lighting preset', '<preset>'] },
      '--quality': {
        parse: 'se',
        help: ['Override the 3D preview quality tier (default: high)', '<tier>'],
      },
      '--equip': {
        parse: 's*e',
        help: ['Bind a model to an equipment socket (repeatable)', '<slot>=<path-or-id>'],
      },
      '--output': {
        parse: 'se',
        help: [
          'One view: new file instead of stdout; several views: required directory of <view>.png files',
          '<file-or-dir>',
        ],
      },
      ...SOURCE_OPTIONS,
      '--input-json': { ...SOURCE_OPTIONS['--input-json'], parse: 'b*' },
    },
  },
  sound: {
    synopsis: 'preview <recipe> --variant <id> --seed <n> --out <dir>',
    summary: 'Write aligned sfx layers before shared space and mastering, plus the production mix',
    options: {
      '--variant': { parse: 's', help: ['Declared variant', '<id>'] },
      '--seed': { parse: 's', help: ['Recipe seed', '<n>'] },
      '--out': { parse: 's', help: ['Preview directory outside the source tree', '<dir>'] },
    },
  },
  bake: {
    synopsis: '<model> <options>',
    summary: 'Bake an authored model clip into a directional game sprite atlas',
    options: {
      '--clip': { parse: 's*=', help: ['Authored model clip', '<id>'] },
      '--ticks': {
        parse: 's*=',
        help: [
          'Increasing sample ticks. The rate must represent all cue times exactly',
          '<0,...> --rate <ticks-per-second>',
        ],
      },
      '--rate': { parse: 's*=' },
      '--camera': {
        parse: 's*=',
        help: [
          'Degrees from +Z toward +X, then above the ground',
          '<azimuth,elevation> --directions <4|8>',
        ],
      },
      '--directions': { parse: 's*=' },
      '--scale': {
        parse: 's*=',
        help: ['Fixed orthographic framing', '<pixels-per-voxel> --canvas <width,height>'],
      },
      '--canvas': { parse: 's*=' },
      '--anchor': {
        parse: 's*=',
        help: ['Source pixel coordinates of the ground origin', '<x,y>'],
      },
      '--palette': {
        parse: 's*=',
        help: ['Dark-to-light ramp, first colour reserved for the outline', '<#rrggbb,...>'],
      },
      '--no-outline': { parse: 'b*', help: ['Use the entire ramp for shading'] },
      '--sprite': {
        parse: 's*=',
        help: ['Pack a native sprite alongside the model (repeatable)', '<file>'],
      },
      '--output': { parse: 's*=', help: ['New game pack directory', '<directory>'] },
    },
  },
  build: {
    input: '<input>',
    summary: 'Build source/workspace outputs declared in source or config',
    options: {
      ...JSON_OPTION,
      ...NO_CACHE,
      '--strict': { parse: 'b', help: ['Turn build warnings into quality-gate errors'] },
      '--sdk': {
        parse: 's*e',
        help: ['Generate runtime SDK adapters and typed hook schemas', 'three|bevy'],
      },
      '--set': {
        parse: 's*=',
        help: ['Override settings (section.key=value, repeatable)', '<key=value>'],
      },
    },
  },
  dev: {
    input: '<input>',
    summary: 'Start live incremental watch server + Three.js viewer',
    options: {
      '--port': {
        parse: 's*',
        usage: '4173',
        help: ['Server port, 0..65535 (default 4173)', '<n>'],
      },
      '--no-open': { parse: 'b*', help: ['Do not open a browser'] },
    },
  },
  library: {
    synopsis: '<command> [args] [--json]',
    summary: 'Browse, catalog, search, inspect, or eject built-in std library modules',
    options: {
      ...JSON_OPTION,
      '--domain': { parse: 's', help: ['Filter search results by domain (search)', '<d>'] },
      '--kind': { parse: 's', help: ['Filter search results by export kind (search)', '<k>'] },
      '--limit': { parse: 's', help: ['Maximum search matches to return (search)', '<n>'] },
      '--workspace': {
        parse: 's*',
        help: ['Resolve workspace imports in catalog output (catalog, repeatable)', '<path>'],
      },
      '--to': {
        parse: 's',
        help: ['Eject destination directory (eject, default: assets/module)', '<dir>'],
      },
      '--force': { parse: 'b', help: ['Overwrite an existing ejected file (eject)'] },
    },
  },
  upgrade: {
    synopsis: '[--check | --version <tag>]',
    summary: 'Upgrade a direct installation to the latest stable release',
    options: {
      '--check': { help: ['Compare versions without downloading assets or writing files'] },
      '--version': { help: ['Select an exact release, including rollback or prerelease', '<tag>'] },
    },
  },
  'install-direct': {
    synopsis: '--version <tag>',
    summary: 'Create a private direct installation from an immutable release',
    options: {
      '--version': { help: ['Select a published tag such as v2.1.0', '<tag>'] },
    },
  },
  // Skills and docs read each other's flags to answer them with their own help pointer.
  skills: {
    synopsis: '[show ashfox | install ashfox --client <id> --scope project|user] [--json]',
    summary: 'List bundled skills and clients, read Markdown or install locally',
    options: {
      ...JSON_OPTION,
      '--client': { parse: 's', help: ['Select a client listed by ashfox skills', '<id>'] },
      '--scope': {
        parse: 's',
        help: ['Install under the working directory or user home', 'project|user'],
      },
      '--replace': { parse: 'b', help: ['Replace an unmodified managed installation'] },
      '--out': { parse: 's' },
    },
  },
  docs: {
    synopsis: '[topic] [--json]',
    summary: 'List topics, read Markdown or query schema [name] --json',
    options: {
      ...JSON_OPTION,
      '--out': {
        parse: 's',
        command: 'export',
        help: ['Write all public guides for offline use', '<directory>'],
      },
      '--client': { parse: 's' },
      '--scope': { parse: 's' },
      '--replace': { parse: 'b' },
    },
    schema: {
      ...JSON_OPTION,
      '--card': { parse: 's', help: ['Print a compact grammar card with docs schema', '<kind>'] },
    },
  },
} as const satisfies Readonly<Record<string, VerbUsage>>);

export type CliVerb = keyof typeof CLI_USAGE;

/** Usage and permitted options of each library action. */
export const LIBRARY_ACTIONS = Object.freeze({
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
} as const satisfies Readonly<
  Record<string, { usage: string; options: readonly (keyof typeof CLI_USAGE.library.options)[] }>
>);

export const CLI_VERBS = Object.freeze(Object.keys(CLI_USAGE) as CliVerb[]);

export const isCliVerb = (value: string | undefined): value is CliVerb =>
  value !== undefined && Object.hasOwn(CLI_USAGE, value);

export const isHelpOrVersion = (command: string): boolean =>
  ['help', '--help', '-h', '--version'].includes(command);

export const isOnboardingCommand = (command: string): boolean =>
  isHelpOrVersion(command) || command === 'doctor' || command === 'init';

/** `ashfox <verb> …`, the usage line of help, doctor and usage errors. */
export const usageLine = (verb: CliVerb): string => {
  const { input, synopsis, options }: VerbUsage = CLI_USAGE[verb];
  const listed = Object.entries(options).map(
    ([flag, { help, usage = help?.[1] }]) => `[${usage ? `${flag} ${usage}` : flag}]`,
  );
  return ['ashfox', verb, synopsis ?? [input, ...listed].filter(Boolean).join(' ')].join(' ');
};

/** Human help for one verb, printed by `ashfox <verb> --help` and `ashfox help <verb>`. */
export const formatVerbHelp = (verb: CliVerb): string => {
  const { summary, options, schema }: VerbUsage = CLI_USAGE[verb];
  const rows = Object.entries({ ...options, ...schema }).flatMap(([flag, { help, command }]) =>
    help ? { syntax: [command, flag, help[1]].filter(Boolean).join(' '), text: help[0] } : [],
  );
  const width = Math.max(...rows.map(({ syntax }) => syntax.length));
  const lines = rows.map(({ syntax, text }) => `  ${syntax.padEnd(width)}  ${text}`);
  return [`Usage: ${usageLine(verb)}`, '', summary, '', 'Options:', ...lines, ''].join('\n');
};

/** One-line usage summary of every verb (doctor `usage`). */
export const usageSummary = (): string => CLI_VERBS.map(usageLine).join('; ');

/** Command list for top-level help. */
export const commandList = (): string =>
  CLI_VERBS.map(
    (verb) => `  ${usageLine(verb).slice('ashfox '.length)}\n      ${CLI_USAGE[verb].summary}`,
  ).join('\n');
