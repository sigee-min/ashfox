import { snapshotEnv, restoreEnv } from './environment';
import assert from 'node:assert/strict';
import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import { dispatchCliCommand } from '../../../src/commands/registry';
import { handleCliFailure } from '../../../src/diagnostics';

export const REPO_ROOT = path.resolve(__dirname, '../../../../..');
export const CLI_BIN = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');
export const SHOWCASE_ROOT = path.join(REPO_ROOT, 'docs/showcase');
export const worker = require.resolve('./observeworker.js');

export const withTempDir = async <T>(
  prefix: string,
  run: (dir: string) => Promise<T> | T,
): Promise<T> => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

export const runCliBin = (
  args: readonly string[],
  options: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'> = {},
): SpawnSyncReturns<string> =>
  spawnSync(process.execPath, [CLI_BIN, ...args], {
    encoding: 'utf8',
    timeout: 120000,
    ...options,
  });

export const spawnCli = (args: readonly string[], options: SpawnOptions = {}): ChildProcess =>
  spawn(process.execPath, [CLI_BIN, ...args], options);

export interface CliRunResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly error?: string;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export const runCliAsync = (
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly input?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  } = {},
): Promise<CliRunResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    child.stdout?.on('data', (c: Buffer) => out.push(c));
    child.stderr?.on('data', (c: Buffer) => err.push(c));
    child.on('error', reject);
    const timeoutMs = options.timeoutMs ?? 180_000;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({
        status,
        signal,
        timedOut,
        error: timedOut ? `timed out after ${timeoutMs}ms` : undefined,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
      });
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
  });

export const assertPng = (bytes: Buffer, width?: number, height?: number): void => {
  assert.ok(bytes.length > 24);
  assert.deepEqual(bytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  if (width !== undefined && height !== undefined) {
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height]);
  }
};

export const showcaseSource = (rel: string): string =>
  fs.readFileSync(path.join(SHOWCASE_ROOT, 'assets', rel), 'utf8');

export const writeFiles = (dir: string, files: Readonly<Record<string, string>>): void => {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
};

export interface PackageSpec {
  readonly name: string;
  readonly root: string;
  readonly entries?: readonly (string | { readonly name: string; readonly path: string })[];
  readonly modules?: readonly { readonly subpath: string; readonly path: string }[];
  readonly dependencies?: readonly (string | { readonly name: string })[];
}

export const pkgSpec = ({
  name,
  root,
  entries = [],
  modules = [],
  dependencies = [],
}: PackageSpec) => ({
  name,
  root,
  manifest: {
    format: 'ashfox-package' as const,
    version: 1 as const,
    entries: entries.map((e) => (typeof e === 'string' ? { name: e, path: `${e}.ashfox` } : e)),
    modules: [...modules],
    dependencies: dependencies.map((d) => (typeof d === 'string' ? { name: d } : d)),
  },
});

export const exportSpec = (
  name: string,
  packageName: string,
  entryName: string,
  format: string,
  directory: string,
  extra: Readonly<Record<string, unknown>> = {},
) => ({ name, entry: { packageName, entryName }, format, directory, ...extra });

export const APPLE_SHARED_MODULE = `ashfox 1
module shared {
  export resource red_skin : material { ramp { mode = auto; base = #c94040; preset = organic; } }
  export resource bark_wood : material { ramp { mode = auto; base = #734b34; preset = wood; } }
  export resource glint_gold : material { ramp { mode = auto; base = #fff5e6; preset = warm; } }
  export resource stem : mask {
    size = (16px, 20px);
    capsule body { from = (8px, 16px); to = (11px, 3px); radius = 3.2px; r2 = 2.5px; }
  }
}
`;

export const APPLE_SPRITE_SOURCE = `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  import "std/sprite/finish" as finishes;
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    at = (64px, 72px); rx = 38px; ry = 34px;
    material = shared.red_skin;
    shade { form = round; finish = finishes.glass; light = top_left; contrast = 2; specular = 2; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top { mask = shared.stem; material = shared.bark_wood; at = (56px, 24px); shade { form = cylinder; light = top_left; contrast = 2; axis = [(4px, 0px), (12px, 20px)]; } }
  star shine { at = (48px, 54px); outer_r = 10px; inner_r = 3px; points = 4; material = shared.glint_gold; shade { form = flat; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}
`;

export interface WorkspaceSpec {
  readonly name: string;
  readonly packages: readonly ReturnType<typeof pkgSpec>[];
  readonly include?: readonly string[];
  readonly ignore?: readonly string[];
  readonly build?: { readonly directory: string };
  readonly exports?: readonly Record<string, unknown>[];
  readonly packs?: readonly Record<string, unknown>[];
  readonly sdk?: readonly string[];
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly strictCues?: boolean;
  readonly files?: Readonly<Record<string, string>>;
  readonly showcaseCopies?: readonly (string | readonly [string, string])[];
}

export const writeWorkspace = (dir: string, spec: WorkspaceSpec): string => {
  fs.mkdirSync(dir, { recursive: true });
  for (const item of spec.showcaseCopies ?? []) {
    const [srcRel, dstRel] = typeof item === 'string' ? [item, `assets/${item}`] : item;
    const dst = path.join(dir, dstRel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(SHOWCASE_ROOT, 'assets', srcRel), dst);
  }
  if (spec.files) writeFiles(dir, spec.files);
  const config: Record<string, unknown> = {
    format: 'ashfox-workspace',
    version: 1,
    name: spec.name,
    packages: spec.packages,
    include: spec.include ?? ['assets/**/*.ashfox'],
    ignore: spec.ignore ?? [],
    build: spec.build ?? { directory: 'dist/build' },
    exports: spec.exports ?? [],
  };
  if (spec.packs !== undefined) config.packs = spec.packs;
  if (spec.sdk !== undefined) config.sdk = spec.sdk;
  if (spec.settings !== undefined) config.settings = spec.settings;
  if (spec.strictCues !== undefined) config.strictCues = spec.strictCues;
  const configPath = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(configPath, JSON.stringify(config));
  return configPath;
};

interface Options {
  readonly stdin?: string | Buffer;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeout?: number;
  readonly executable?: string;
}

let pending = Promise.resolve();
export const commandOutput = (args: readonly string[], options: Options = {}) => {
  const result = pending.then(() => dispatch(args, options));
  pending = result.then(
    () => {},
    () => {},
  );
  return result;
};

const dispatch = async (
  args: readonly string[],
  { stdin = '', env, cwd, timeout = 120000, executable = worker }: Options,
) => {
  await waitForMeshoptEncoder();
  const previousCwd = process.cwd();
  const previous = snapshotEnv();
  const command = args[0] ?? 'help';
  const exit = process.exitCode;
  const deadline = AbortSignal.timeout(timeout);
  const input = Readable.from([Buffer.from(stdin)]);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const capture =
    (chunks: Buffer[]) =>
    (
      chunk: string | Uint8Array,
      encoding?: BufferEncoding | (() => void),
      callback?: () => void,
    ) => {
      if (typeof encoding === 'function') {
        callback = encoding;
        encoding = undefined;
      }
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : Buffer.from(chunk));
      if (callback) queueMicrotask(callback);
      return true;
    };
  const restore: (() => void)[] = [];
  try {
    const inputMock = mock.getter(process, 'stdin', () => input);
    restore.push(() => inputMock.mock.restore());
    const stdoutMock = mock.method(process.stdout, 'write', capture(stdout));
    restore.push(() => stdoutMock.mock.restore());
    const stderrMock = mock.method(process.stderr, 'write', capture(stderr));
    restore.push(() => stderrMock.mock.restore());
    if (cwd) process.chdir(cwd);
    if (env) restoreEnv(env);
    process.exitCode = 0;
    await dispatchCliCommand({ command, args, executable, signal: deadline }).catch((error) =>
      handleCliFailure(command, args, error),
    );
    deadline.throwIfAborted();
    return {
      status: process.exitCode,
      bytes: Buffer.concat(stdout),
      get stdout() {
        return this.bytes.toString();
      },
      stderr: Buffer.concat(stderr).toString(),
    };
  } finally {
    for (const reset of restore.reverse()) reset();
    restoreEnv(previous);
    process.exitCode = exit;
    process.chdir(previousCwd);
  }
};

export const runJson = async (...args: string[]) => {
  const res = await commandOutput(args, { timeout: 300000 });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, true, res.stdout);
  return json;
};

export const checkOutput = async (
  args: readonly string[],
  stdin: string | Buffer,
  status = 0,
  env = process.env,
): Promise<Buffer> => {
  const result = await commandOutput(['check', ...args], { stdin, env });
  assert.equal(result.status, status, args.join(' '));
  return result.bytes;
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

export const workspaceReport = async (command: string, input: string, env?: NodeJS.ProcessEnv) => {
  const reply = await commandOutput([command, input, '--json'], { env });
  const report = JSON.parse(reply.stdout);
  assert.equal(report.ok, reply.status === 0, reply.stdout + reply.stderr);
  return report;
};
export const success = (report: Awaited<ReturnType<typeof workspaceReport>>) => {
  assert.equal(report.ok, true, JSON.stringify(report));
  return report.result;
};
