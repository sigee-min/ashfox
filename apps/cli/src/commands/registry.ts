import { suggestionText } from '@ashfox/internal-contracts';
import { BuildFailure } from '@ashfox/asset-build';
import { runDevCommand } from '../dev/cli';
import { runDocsCommand, runSkillsCommand } from '../docs/cli';
import { runLibraryCommand } from '../library/cli';
import { runMediaCommand } from '../observe/cli';
import { runDoctorCommand, runHelpOrVersion, runInitCommand } from '../onboarding/cli';
import { runUpgrade } from '../upgrade/cli';
import { runSoundCommand } from './sound';
import { runBakeCommand } from './bake';
import { runBuildCommand } from './build';
import { runCheckCommand } from './check';
import { CLI_VERBS, formatVerbHelp, isCliVerb, isHelpOrVersion, type CliVerb } from './usage';

interface CliCommandContext {
  readonly command: string;
  readonly args: readonly string[];
  readonly executable: string;
  readonly signal: AbortSignal;
  readonly workerEnv?: NodeJS.ProcessEnv;
}

type CliCommandHandler = (context: CliCommandContext) => Promise<void> | void;

const CLI_COMMANDS: Readonly<Record<CliVerb, CliCommandHandler>> = Object.freeze({
  upgrade: runUpgrade,
  'install-direct': runUpgrade,
  init: ({ args }) => runInitCommand(args),
  doctor: ({ args }) => runDoctorCommand(args),
  check: ({ args, executable, signal, workerEnv }) =>
    runCheckCommand(args, executable, signal, workerEnv),
  render: ({ args, executable, signal, workerEnv }) =>
    runMediaCommand(args, executable, signal, workerEnv),
  sound: ({ args, signal }) => runSoundCommand(args, signal),
  bake: ({ args, signal }) => runBakeCommand(args, signal),
  build: ({ args, executable, signal }) => runBuildCommand(args, executable, signal),
  dev: ({ args, executable, signal }) => runDevCommand(args, executable, signal),
  library: ({ args }) => runLibraryCommand(args),
  skills: ({ args }) => runSkillsCommand(args),
  docs: ({ args }) => runDocsCommand(args),
});

/** Routes parsed CLI invocation to help/version onboarding or the closed command table. */
export const dispatchCliCommand = async (context: CliCommandContext): Promise<void> => {
  if (isHelpOrVersion(context.command)) {
    runHelpOrVersion(context.command, context.args);
    return;
  }
  if (!isCliVerb(context.command)) {
    throw new BuildFailure(
      'cli.arguments',
      `Unknown command "${context.command}".${suggestionText(context.command, CLI_VERBS)} Expected ${CLI_VERBS.join(', ')}.`,
      2,
    );
  }
  // A later -h can be an option value (for example, render --output -h).
  const shortHelp =
    context.args[1] === '-h' || (context.command === 'init' && context.args.includes('-h'));
  if (
    (shortHelp || context.args.includes('--help')) &&
    (!['upgrade', 'install-direct'].includes(context.command) || context.args.length === 2)
  ) {
    process.stdout.write(formatVerbHelp(context.command));
    return;
  }
  await CLI_COMMANDS[context.command](context);
};
