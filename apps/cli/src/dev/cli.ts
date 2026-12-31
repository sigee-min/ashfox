import { spawn } from 'node:child_process';
import { BuildFailure } from '@ashfox/asset-build';
import { parseCliArgs } from '../commands/args';
import { CLI_USAGE } from '../commands/usage';
import { formatDiagnosticLine } from '../diagnostics';
import { startDevSession } from './watch';

interface DevCliOptions {
  readonly input: string;
  readonly port: number;
  readonly open: boolean;
}

const DEFAULT_PORT = 4173;
const INVALID_PORT = 'Invalid --port value; expected 0..65535';

const parseDevArgs = (args: readonly string[]): DevCliOptions => {
  const { flags, lists, positionals } = parseCliArgs(args, {
    options: CLI_USAGE.dev.options,
    onUnknown: (flag) => `Unknown option "${flag}" for ashfox dev`,
    onMissing: () => INVALID_PORT,
  });
  let port = DEFAULT_PORT;
  for (const raw of lists['--port'] ?? []) {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      throw new BuildFailure('cli.arguments', INVALID_PORT, 2);
    }
    port = parsed;
  }
  if (positionals.length !== 1) {
    throw new BuildFailure(
      'cli.arguments',
      'Usage: ashfox dev <workspace|file.ashfox> [--port 4173] [--no-open]',
      2,
    );
  }
  return { input: positionals[0]!, port, open: !flags.has('--no-open') };
};

const openBrowserUrl = (url: string): void => {
  const [command, args]: [string, string[]] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  const warn = (reason: string): void => {
    process.stderr.write(
      formatDiagnosticLine(
        {
          code: 'dev.browser',
          message: `Warning: Could not open the browser (${reason}). Open the printed URL manually.`,
        },
        'ashfox dev',
      ),
    );
  };

  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', (error) => warn(error.message));
    child.once('exit', (code, signal) => {
      if (code !== 0) warn(signal ? `signal ${signal}` : `exit code ${code}`);
    });
    child.unref();
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
  }
};

export const runDevCommand = async (
  args: readonly string[],
  executable: string,
  signal: AbortSignal,
): Promise<void> => {
  const { input, port, open } = parseDevArgs(args);
  const session = await startDevSession(input, port, signal, executable);
  process.stdout.write(`Ashfox Dev listening at ${session.url}\n`);
  if (open) openBrowserUrl(session.url);
  await new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  await session.close();
};
