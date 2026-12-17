import { CdpFrameBuffer } from './cdpFrames';
import { chromeShutdown } from './shutdown';
import { traceRender } from './trace';
import { findChromeExecutable } from '../../../../scripts/shared/chrome';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { BuildFailure } from '@ashfox/asset-build';
import type { WorldGltfBundle } from '@ashfox/engine-core';
import type { WorldAssetServer } from './worldAssets';
declare const ASHFOX_OBSERVER_BUNDLE: string;

/** Each CDP request receives its own deadline, not the whole render. */
export const CHROME_COMMAND_TIMEOUT_SECONDS = 120;

export const requireChromeExecutable = (): string => {
  const executable = findChromeExecutable();
  if (!executable)
    throw new BuildFailure(
      'capture.browser',
      'Chrome/Chromium is required for rendering. Set ASHFOX_CHROME_PATH to its executable.',
      3,
    );
  return executable;
};

interface Reply {
  id?: number;
  method?: string;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { message: string };
}
interface ChromePageSession {
  readonly evaluate: <T = unknown>(expression: string) => Promise<T>;
  readonly navigate: (url: string) => Promise<void>;
  readonly cdp: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
}
interface ChromeRendererOptions {
  /** Pass `null` to skip injecting the CLI observer bundle and run isolated pages via `runPage`. */
  readonly observerBundle?: string | null;
}

const OBSERVER_CSP =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; connect-src data: blob: http://127.0.0.1:*; img-src data: blob: http://127.0.0.1:*; media-src data: blob:; style-src 'unsafe-inline'\">";

const SET_CSP_EXPRESSION = 'document.head.innerHTML = ' + JSON.stringify(OBSERVER_CSP);

export class ChromeRenderer {
  constructor(private readonly options?: ChromeRendererOptions) {}
  private child?: ChildProcess;
  private closing?: Promise<void>;
  private warmupResult?: Promise<void>;
  private shutdown?: () => Promise<void>;
  private profile?: string;
  private pipe?: Writable;
  private serial = 0;
  private readonly frameBuffer = new CdpFrameBuffer();
  private session?: string;
  private world?: {
    readonly bundle: WorldGltfBundle;
    readonly structures: string;
    readonly server: WorldAssetServer;
  };
  async worldAssets(
    bundle: WorldGltfBundle,
    structures: ReadonlySet<string>,
    start: () => Promise<WorldAssetServer>,
  ): Promise<WorldAssetServer> {
    const key = JSON.stringify([...structures].sort());
    if (this.world?.bundle === bundle && this.world.structures === key) return this.world.server;
    await this.closeWorldAssets();
    const server = await start();
    this.world = { bundle, structures: key, server };
    void traceRender('world asset server up');
    return server;
  }
  private async closeWorldAssets(): Promise<void> {
    const world = this.world;
    this.world = undefined;
    await world?.server.close();
  }
  private readonly pending = new Map<
    number,
    {
      resolve: (v: Record<string, unknown>) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly eventWaiters = new Map<
    string,
    {
      resolve: () => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  warmup(): void {
    const result = (this.warmupResult ??= this.start());
    // The first capture that needs Chrome reports startup failures.
    void result.catch(() => {});
  }
  async start(): Promise<void> {
    if (this.warmupResult) {
      try {
        await this.warmupResult;
      } finally {
        this.warmupResult = undefined;
      }
      return;
    }
    if (this.closing) await this.closing;
    if (this.child) return;
    const executable = requireChromeExecutable();
    void traceRender('browser start');
    this.profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-render-'));
    const child = this.spawnProcess(executable, this.profile);
    this.attachPipes(child);
    try {
      if (this.options?.observerBundle !== null) await this.initializeObserver();
      void traceRender('browser ready');
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  private spawnProcess(executable: string, profile: string): ChildProcess {
    const angle = process.env.ASHFOX_CHROME_ANGLE || 'swiftshader';
    return spawn(
      executable,
      [
        '--headless=new',
        '--remote-debugging-pipe',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-extensions',
        '--no-first-run',
        '--no-default-browser-check',
        `--use-angle=${angle}`,
        ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : []),
        '--user-data-dir=' + profile,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    );
  }
  private attachPipes(child: ChildProcess): void {
    this.child = child;
    this.pipe = child.stdio[3] as Writable;
    const pipe = this.pipe;
    this.shutdown = chromeShutdown(child, () => {
      pipe.write(JSON.stringify({ id: ++this.serial, method: 'Browser.close' }) + '\0', (error) => {
        if (error) child.kill('SIGTERM');
      });
    });
    pipe.on('error', (error) => this.fail(error));
    (child.stdio[4] as Readable).on('data', (chunk) => this.consumeChunk(chunk));
    child.once('error', (error) => this.fail(error));
    child.once('exit', () => this.fail(new Error('Renderer process exited')));
  }
  private consumeChunk(chunk: Buffer): void {
    const frames = this.frameBuffer.push(chunk);
    if (frames === null) {
      this.fail(new Error('Renderer response exceeds 96 MiB'));
      void this.close();
      return;
    }
    for (const data of frames) this.handleFrame(data);
  }
  private handleFrame(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.fail(new Error(`Malformed renderer CDP frame: ${detail}`));
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.fail(new Error('Malformed renderer CDP frame: expected JSON object'));
      return;
    }
    const reply = parsed as Reply;
    if (reply.id === undefined) {
      this.resolveEvent(reply);
      return;
    }
    const pending = this.pending.get(reply.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(reply.id);
    if (reply.error) pending.reject(new Error(reply.error.message));
    else pending.resolve(reply.result ?? {});
  }
  private async initializeObserver(): Promise<void> {
    const target = await this.call('Target.createTarget', {
      url: 'about:blank',
    });
    const attached = await this.call('Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true,
    });
    this.session = String(attached.sessionId);
    await this.call('Runtime.enable', {}, this.session);
    await this.evaluate(SET_CSP_EXPRESSION);
    await this.evaluate(this.options?.observerBundle ?? ASHFOX_OBSERVER_BUNDLE);
  }
  private resolveEvent(reply: Reply): void {
    if (!reply.method || !reply.sessionId) return;
    const key = `${reply.sessionId}:${reply.method}`;
    const waiter = this.eventWaiters.get(key);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.eventWaiters.delete(key);
    waiter.resolve();
  }
  private waitForEvent(sessionId: string, method: string): Promise<void> {
    const key = `${sessionId}:${method}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventWaiters.delete(key);
        reject(
          new BuildFailure(
            'capture.timeout',
            `Chrome event ${method} exceeded ${CHROME_COMMAND_TIMEOUT_SECONDS} seconds`,
            3,
          ),
        );
      }, CHROME_COMMAND_TIMEOUT_SECONDS * 1000);
      this.eventWaiters.set(key, { resolve, reject, timer });
    });
  }
  private fail(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.eventWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.eventWaiters.clear();
  }
  private call(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    if (this.closing || !this.pipe || !this.child) {
      return Promise.reject(new BuildFailure('capture.cancelled', 'Renderer stopped', 130));
    }
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BuildFailure(
            'capture.timeout',
            `Chrome command exceeded ${CHROME_COMMAND_TIMEOUT_SECONDS} seconds`,
            3,
          ),
        );
        void this.close();
      }, CHROME_COMMAND_TIMEOUT_SECONDS * 1000);
      this.pending.set(id, { resolve, reject, timer });
      this.pipe!.write(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }) + '\0',
        (error) => {
          if (error) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(error);
          }
        },
      );
    });
  }
  private async evaluateIn(sessionId: string | undefined, expression: string): Promise<unknown> {
    const reply = await this.call(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (reply.exceptionDetails)
      throw new BuildFailure('capture.render', JSON.stringify(reply.exceptionDetails), 3);
    const result = reply.result as { value?: unknown } | undefined;
    return result?.value;
  }
  evaluate(expression: string): Promise<unknown> {
    return this.evaluateIn(this.session, expression);
  }
  async withPage<T = unknown>(fn: (page: ChromePageSession) => Promise<T>): Promise<T> {
    await this.start();
    const target = await this.call('Target.createTarget', {
      url: 'about:blank',
    });
    const targetId = String(target.targetId);
    try {
      const attached = await this.call('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      const sessionId = String(attached.sessionId);
      await this.call('Runtime.enable', {}, sessionId);
      const page: ChromePageSession = {
        evaluate: <R = unknown>(expression: string) =>
          this.evaluateIn(sessionId, expression) as Promise<R>,
        cdp: (method: string, params: Record<string, unknown> = {}) =>
          this.call(method, params, sessionId),
        navigate: async (url: string) => {
          await this.call('Page.enable', {}, sessionId);
          const loaded = this.waitForEvent(sessionId, 'Page.loadEventFired');
          await this.call('Page.navigate', { url }, sessionId);
          await loaded;
        },
      };
      return await fn(page);
    } finally {
      await this.call('Target.closeTarget', { targetId }).catch(() => {});
    }
  }
  async runPage<T = unknown>(scripts: readonly string[], expression: string): Promise<T> {
    return this.withPage(async (page) => {
      await page.evaluate(SET_CSP_EXPRESSION);
      for (const script of scripts) await page.evaluate(script);
      return page.evaluate<T>(expression);
    });
  }
  interrupt(): void {
    this.fail(new BuildFailure('capture.cancelled', 'Renderer stopped', 130));
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.stop()
      .finally(() => this.closeWorldAssets())
      .finally(() => {
        this.closing = undefined;
      });
    return this.closing;
  }
  private async stop(): Promise<void> {
    this.child = undefined;
    this.session = undefined;
    this.interrupt();
    if (this.shutdown) {
      await this.shutdown();
      void traceRender('browser closed');
    }
    this.shutdown = undefined;
    this.pipe = undefined;
    if (this.profile) {
      await fs.promises.rm(this.profile, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
      this.profile = undefined;
    }
    this.frameBuffer.reset();
  }
}
