import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { startDevSession } from '../../../src/dev/watch';
import { CLI_BIN, spawnCli } from './observecheck';

export type DevSession = Awaited<ReturnType<typeof startDevSession>>;

export interface DevState {
  readonly revision: number;
  readonly ok: boolean;
  readonly kind: string;
  readonly selected: string;
  readonly products: readonly { readonly id: string }[];
  readonly png?: string;
  readonly vfx?: unknown;
}

export const waitForDevUrl = (child: ChildProcess): Promise<string> =>
  new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for dev server: ${buffer}`)),
      30000,
    );
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`ashfox dev exited early (${code}): ${buffer}`));
    });
  });

export const withDevCli = async <T>(
  target: string,
  run: (baseUrl: string, child: ChildProcess) => Promise<T>,
  extraArgs: readonly string[] = [],
): Promise<T> => {
  const child = spawnCli(['dev', target, '--port', '0', '--no-open', ...extraArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });
  try {
    const baseUrl = await waitForDevUrl(child);
    return await run(baseUrl, child);
  } finally {
    if (!exited) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (!exited) child.kill('SIGKILL');
          resolve();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill('SIGTERM');
      });
    }
  }
};

export const withDevSession = async <T>(
  target: string,
  run: (session: DevSession, controller: AbortController) => Promise<T>,
): Promise<T> => {
  Object.assign(globalThis, { ASHFOX_DEV_VIEWER_BUNDLE: '' });
  const controller = new AbortController();
  const session = await startDevSession(target, 0, controller.signal, CLI_BIN);
  try {
    return await run(session, controller);
  } finally {
    await session.close();
    controller.abort();
  }
};

export const readSseUntil = async <T extends Record<string, unknown>>(
  baseUrl: string,
  trigger: () => void,
  match: (payload: T) => boolean,
  maxReads = 8,
): Promise<T[]> => {
  const abort = new AbortController();
  const res = await fetch(`${baseUrl}/events`, { signal: abort.signal });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  assert.match(decoder.decode(first.value), /ready/);
  trigger();
  const seen: T[] = [];
  try {
    for (let i = 0; i < maxReads; i += 1) {
      const next = await reader.read();
      const text = decoder.decode(next.value ?? new Uint8Array());
      let matched = false;
      for (const line of text.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const payload = JSON.parse(line.slice(6)) as T;
        seen.push(payload);
        if (match(payload)) matched = true;
      }
      if (matched) break;
    }
  } finally {
    abort.abort();
  }
  return seen;
};

export const readDevState = async (url: string): Promise<DevState> =>
  (await (await fetch(`${url}/api/state`)).json()) as DevState;

export const waitForRevision = async (
  url: string,
  after: number,
  ready: () => boolean = () => true,
): Promise<DevState> => {
  for (const deadline = Date.now() + 180_000; Date.now() < deadline;) {
    const state = await readDevState(url);
    if (state.revision > after && ready()) return state;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`dev revision did not advance past ${after}`);
};

export const editSource = (
  file: string,
  mutate: (source: string, file: string) => string,
): void => {
  const before = fs.readFileSync(file, 'utf8');
  const after = mutate(before, file);
  assert.notEqual(after, before, `edit made no change to ${file}`);
  fs.writeFileSync(file, after);
};

export const replaceText = (file: string, from: string, to: string): void =>
  editSource(file, (source) => {
    assert.ok(source.includes(from), `${file} lacks ${from}`);
    return source.replace(from, to);
  });

export const bumpHexColor = (source: string, file = 'source'): string => {
  const match = /#([0-9a-f]{6})\b/i.exec(source);
  assert.ok(match, `${file} lacks a #rrggbb color literal`);
  const next = ((parseInt(match[1]!, 16) + 0x010101) & 0xffffff).toString(16).padStart(6, '0');
  return `${source.slice(0, match.index)}#${next}${source.slice(match.index + 7)}`;
};
