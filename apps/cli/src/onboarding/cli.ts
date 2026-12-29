import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AUDIO_POLICY, SOUND_SOURCE_KINDS } from '@ashfox/audio-core';
import { BuildFailure, WORKER_JOB_TIMEOUT_SECONDS } from '@ashfox/asset-build';
import {
  ASHFOX_WORKSPACE_VERSION,
  DEFAULT_WORKSPACE_LIMITS,
  SOUND_WORK_LIMITS,
  SDK_TARGETS,
  SPRITE_PROFILES,
  SPRITE_CANVAS_MAX,
} from '@ashfox/engine-core';
import { parseCliArgs } from '../commands/args';
import { CLI_VERBS, commandList, formatVerbHelp, isCliVerb, usageSummary } from '../commands/usage';
import { emitCliResult } from '../diagnostics';
import { DEFAULT_VIEW } from '@ashfox/render-core/observation/contract';
import { CHROME_COMMAND_TIMEOUT_SECONDS, findChromeExecutable } from '../observe/chrome';
import { STDIN_LIMIT_BYTES } from '../observe/cli';
import { MEDIA_LIMIT_BYTES } from '../observe/operations';

declare const ASHFOX_VERSION: string;
declare const ASHFOX_STARTER: Readonly<Record<string, string>>;
const cliVersion = typeof ASHFOX_VERSION === 'string' ? ASHFOX_VERSION : 'dev';
const help = `Ashfox ${cliVersion} — game assets from code

Start in your project folder:
  ashfox init my-game
  ashfox build my-game/.ashfoxworkspace.mjs --json

Commands:
${commandList()}

--output <file> saves media; existing files are refused.
--version prints the installed product version. doctor/init/library/docs/skills accept --json.
ashfox <command> --help (or ashfox help <command>) prints that command's options.
Use -h after ashfox or a command to display the same help.
Full options: https://ashfox.io/docs/guides/cli/
`;
const commandPath = (file: string): string => {
  if (/^[a-zA-Z0-9_./:-]+$/u.test(file)) return file;
  // PowerShell doubles an apostrophe in a literal. POSIX shells close and reopen the literal.
  const literal =
    process.platform === 'win32'
      ? file.replace(/['\u2018-\u201b]/gu, '$&$&')
      : file.replaceAll("'", "'\\''");
  return `'${literal}'`;
};
const init = (folder: string, json: boolean): void => {
  const target = path.resolve(folder);
  const parent = path.dirname(target);
  if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) {
    throw new BuildFailure('init.parent', 'The parent folder must already exist.', 2);
  }
  // Exclusive directory creation refuses existing folders and symlinks, even empty ones.
  try {
    fs.mkdirSync(target);
  } catch (error) {
    throw new BuildFailure(
      'init.destination',
      `Choose a new folder; nothing was changed. ${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
  try {
    for (const [name, source] of Object.entries(ASHFOX_STARTER)) {
      fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
      fs.writeFileSync(path.join(target, name), source, { flag: 'wx' });
    }
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    throw error;
  }
  emitCliResult(
    'init',
    { directory: target, files: Object.keys(ASHFOX_STARTER), version: cliVersion },
    json,
    `Created asset project in ${folder}\nSources: assets/ · Generated output: build/\nBuild: ashfox build ${commandPath(`${folder}/.ashfoxworkspace.mjs`)} --json\nIntegration: node ${commandPath(`${folder}/assets.mjs`)}\n`,
  );
};
const doctorPayload = (capture: boolean, chrome: string | null) => ({
  version: cliVersion,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  commands: [...CLI_VERBS],
  exports: { glb: true, png: true, wav: true, ogg: true, java_structure: true },
  capture: { available: capture, executable: chrome },
  ogg: { available: true, builtin: true },
  render: {
    format: 'ashfox-render',
    version: 2,
    inputs: ['ashfox-file', 'memory-source-graph'],
    media: ['image/png', 'image/gif'],
    viewDefaults: DEFAULT_VIEW,
    limits: {
      stdinBytes: STDIN_LIMIT_BYTES,
      workerJobSeconds: WORKER_JOB_TIMEOUT_SECONDS,
      chromeCommandSeconds: CHROME_COMMAND_TIMEOUT_SECONDS,
      mediaBytes: MEDIA_LIMIT_BYTES,
    },
  },
  workspace: {
    file: '.ashfoxworkspace',
    executableFile: '.ashfoxworkspace.mjs',
    version: ASHFOX_WORKSPACE_VERSION,
    required: false,
  },
  sound: {
    contract: AUDIO_POLICY,
    sources: SOUND_SOURCE_KINDS,
    features: [
      'curves',
      'envelopes',
      'filters',
      'eq',
      'drive',
      'fx',
      'duck',
      'drift',
      'space',
      'stereo',
      'sequences',
      'variation',
      'loops',
      'material',
      'granular',
      'whoosh',
      'waveguide',
      'mastering',
    ],
    sample_rate: 48000,
    channels: [1, 2],
    loopCodecs: ['wav', 'ogg'],
    output: 'fixed-gain',
    limits: {
      durationSeconds: 30,
      variants: 8,
      workspaceSources: DEFAULT_WORKSPACE_LIMITS.maxEntries,
      workspaceRawFrames: SOUND_WORK_LIMITS.outputFrames,
      eventFrames: SOUND_WORK_LIMITS.eventFrames,
      weightedFrames: SOUND_WORK_LIMITS.weightedFrames,
    },
  },
  sprite: {
    profiles: [...SPRITE_PROFILES],
    sizes: Array.from({ length: SPRITE_CANVAS_MAX }, (_, index) => index + 1),
    features: [
      'oklch-ramps',
      'shapes',
      'patterns',
      'outlines',
      'inner-rim',
      'cpu-audit',
      'inspect-sheet',
    ],
  },
  source: '.ashfox',
  outputs: ['glb', 'png', 'wav', 'java_structure', 'java_block', 'geckolib5', 'bedrock'],
  packs: {
    formats: ['minecraft_java', 'game_assets'],
    itemDefinitions: ['modern'],
    metadata: ['range'],
    audio: 'vorbis',
    encoder: 'Built-in WebAssembly Ogg Vorbis (libvorbis)',
    archive: 'zip',
  },
  sdk: { targets: [...SDK_TARGETS], outputDirectory: 'sdk' },
  usage: usageSummary(),
});

const doctor = (json: boolean): void => {
  const chrome = findChromeExecutable();
  const browser = chrome
    ? spawnSync(chrome, ['--version'], { timeout: 5000, encoding: 'utf8' })
    : undefined;
  const capture = browser?.status === 0;
  emitCliResult(
    'doctor',
    doctorPayload(capture, chrome ?? null),
    json,
    `Ashfox ${cliVersion} · Node ${process.version}\nGLB / PNG / WAV / OGG: ready (built-in)\nRender (Chrome): ${capture ? 'ready' : 'optional — install Chrome or set ASHFOX_CHROME_PATH'}\n`,
  );
};
const parseJsonCommandArgs = (
  command: 'init' | 'doctor',
  args: readonly string[],
): { readonly positionals: readonly string[]; readonly json: boolean } => {
  const onlyJson = () => 'Only --json is supported for this command.';
  const { flags, positionals } = parseCliArgs(args, {
    options: { '--json': 'b' },
    onUnknown: onlyJson,
    onDuplicate: onlyJson,
  });
  if (positionals.length !== (command === 'init' ? 1 : 0)) {
    const usage =
      command === 'init'
        ? 'Usage: ashfox init <new-folder> [--json]'
        : 'Usage: ashfox doctor [--json]';
    throw new BuildFailure('cli.arguments', usage, 2);
  }
  return { positionals, json: flags.has('--json') };
};

const helpOrVersion = (command: string, args: readonly string[]): string => {
  const topic = args[1];
  if (command !== '--version' && args.length === 2 && isCliVerb(topic))
    return formatVerbHelp(topic);
  if (args.length > 1) {
    throw new BuildFailure(
      'cli.arguments',
      `Unexpected argument "${topic}"; expected a command name`,
      2,
    );
  }
  return command === '--version' ? cliVersion + '\n' : help;
};

export const runHelpOrVersion = (command: string, args: readonly string[]): void => {
  process.stdout.write(helpOrVersion(command, args));
};

export const runInitCommand = (args: readonly string[]): void => {
  const { positionals, json } = parseJsonCommandArgs('init', args);
  init(positionals[0]!, json);
};

export const runDoctorCommand = (args: readonly string[]): void => {
  const { json } = parseJsonCommandArgs('doctor', args);
  doctor(json);
};
