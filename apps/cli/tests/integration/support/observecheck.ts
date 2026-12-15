import assert from 'node:assert/strict';
import path from 'node:path';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import { runCheckCommand } from '../../../src/commands/check';
import { handleCliFailure } from '../../../src/diagnostics';

const cli = path.join(__dirname, '../../../dist/ashfox.cjs');
export const checkOutput = async (
  args: readonly string[],
  stdin: string | Buffer,
  status = 0,
  env = process.env,
): Promise<Buffer> => {
  const previous = process.env;
  const command = ['check', ...args];
  const exit = process.exitCode;
  const input = mock.getter(process, 'stdin', () => Readable.from([Buffer.from(stdin)]));
  const out = mock.method(process.stdout, 'write', () => true);
  const err = mock.method(process.stderr, 'write', () => true);
  try {
    process.env = env;
    process.exitCode = 0;
    await runCheckCommand(command, cli, new AbortController().signal).catch((error) =>
      handleCliFailure('check', command, error),
    );
    assert.equal(process.exitCode, status, args.join(' '));
    assert.equal(out.mock.callCount(), 1);
    return Buffer.from(String(out.mock.calls[0]!.arguments[0]));
  } finally {
    err.mock.restore();
    out.mock.restore();
    input.mock.restore();
    process.env = previous;
    process.exitCode = exit;
  }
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
