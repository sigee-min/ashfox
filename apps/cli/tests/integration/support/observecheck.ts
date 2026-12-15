import assert from 'node:assert/strict';
import path from 'node:path';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import { dispatchCliCommand } from '../../../src/commands/registry';
import { handleCliFailure } from '../../../src/diagnostics';

const cli = path.join(__dirname, '../../../dist/ashfox.cjs');
export const commandOutput = async (
  args: readonly string[],
  stdin: string | Buffer = '',
  env = process.env,
  cwd = process.cwd(),
) => {
  const previousCwd = process.cwd();
  const previous = process.env;
  const command = args[0]!;
  const exit = process.exitCode;
  const input = mock.getter(process, 'stdin', () => Readable.from([Buffer.from(stdin)]));
  const out = mock.method(process.stdout, 'write', () => true);
  const err = mock.method(process.stderr, 'write', () => true);
  try {
    process.chdir(cwd);
    process.env = env;
    process.exitCode = 0;
    await dispatchCliCommand({
      command,
      args,
      executable: cli,
      signal: new AbortController().signal,
    }).catch((error) => handleCliFailure(command, args, error));
    assert.equal(out.mock.callCount(), 1);
    return {
      status: process.exitCode,
      stdout: String(out.mock.calls[0]!.arguments[0]),
      stderr: err.mock.calls.map((call) => String(call.arguments[0])).join(''),
    };
  } finally {
    err.mock.restore();
    out.mock.restore();
    input.mock.restore();
    process.env = previous;
    process.exitCode = exit;
    process.chdir(previousCwd);
  }
};

export const checkOutput = async (
  args: readonly string[],
  stdin: string | Buffer,
  status = 0,
  env = process.env,
): Promise<Buffer> => {
  const result = await commandOutput(['check', ...args], stdin, env);
  assert.equal(result.status, status, args.join(' '));
  return Buffer.from(result.stdout);
};

export const assertCheckError = async (
  args: string[],
  code: string,
  message: string,
  stdin: string | Buffer = '{invalid source}',
): Promise<void> => {
  assert.deepEqual(
    JSON.parse(String(await checkOutput(args, stdin, 2))),
    {
      format: 'ashfox-cli-result',
      version: 1,
      command: 'check',
      ok: false,
      result: null,
      diagnostics: [{ severity: 'error', code, message }],
    },
    args.join(' '),
  );
};
