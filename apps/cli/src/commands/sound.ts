import { BuildFailure, publishSoundPreview } from '@ashfox/asset-build';
import { parseCliArgs } from './args';
import { CLI_USAGE, usageLine } from './usage';

export const runSoundCommand = (args: readonly string[], signal: AbortSignal) => {
  const { positionals, values } = parseCliArgs(args, CLI_USAGE.sound);
  const [action, source] = positionals;
  const { '--variant': variant, '--seed': seed, '--out': out } = values;
  if (
    action !== 'preview' ||
    positionals.length !== 2 ||
    !source?.endsWith('.ashfox') ||
    !variant ||
    !seed ||
    !/^\d+$/u.test(seed) ||
    !out
  )
    throw new BuildFailure('cli.arguments', usageLine('sound'), 2);
  return publishSoundPreview(source, variant, Number(seed), out, signal);
};
