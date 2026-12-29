import { CdpFrameBuffer } from './cdpFrames';
import { traceRender } from './trace';
export { findChromeExecutable } from '../../../../scripts/shared/chrome';
import { findChromeExecutable } from '../../../../scripts/shared/chrome';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { BuildFailure } from '@ashfox/asset-build';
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
interface Waiter<T> {
  resolve: (v: T) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const OBSERVER_CSP =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src data: blob: http://127.0.0.1:*; img-src data: blob: http://127.0.0.1:*; media-src data: blob:; style-src 'unsafe-inline'\">";
const SET_CSP_EXPRESSION = 'document.head.innerHTML = ' + JSON.stringify(OBSERVER_CSP);

const chromeShutdown = (
  child: ChildProcess,
  requestClose: () => void,
  graceMs = 2000,
): (() => Promise<void>) => {
  let ended = false;
  let stopping: Promise<void> | undefined;
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => {
      ended = true;
      resolve();
    }),
  );
  return () =>
    (stopping ??= (async () => {
      if (ended) return;
      const terminate = setTimeout(() => child.kill('SIGTERM'), graceMs);
      const force = setTimeout(() => child.kill('SIGKILL'), graceMs * 2);
      try {
        try {
          requestClose();
        } catch {
          child.kill('SIGTERM');
        }
        await closed;
      } finally {
        clearTimeout(terminate);
        clearTimeout(force);
      }
    })());
};

const rejectWaiters = <K, T>(map: Map<K, Waiter<T>>, error: Error): void => {
  for (const w of map.values()) {
    clearTimeout(w.timer);
    w.reject(error);
  }
  map.clear();
};

export class ChromeRenderer {
  constructor(private readonly options?: { readonly observerBundle?: string | null }) {}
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
    readonly files: ReadonlyMap<string, Uint8Array>;
    readonly server: WorldAssetServer;
  };
  private readonly pending = new Map<number, Waiter<Record<string, unknown>>>();
  private readonly eventWaiters = new Map<string, Waiter<void>>();

  /** The server of the last world, kept while the views of one generation are captured. */
  async worldAssets(
    files: ReadonlyMap<string, Uint8Array>,
    start: () => Promise<WorldAssetServer>,
  ): Promise<WorldAssetServer> {
    if (this.world?.files === files) return this.world.server;
    await this.closeWorldAssets();
    const server = await start();
    this.world = { files, server };
    void traceRender('world asset server up');
    // A runtime checks digests, which a page can only do on a secure origin; loopback is one.
    await this.start();
    if (this.options?.observerBundle !== null) {
      await this.navigateIn(this.session!, server.pageUrl);
      await this.installObserver();
    }
    return server;
  }
  private async closeWorldAssets(): Promise<void> {
    const world = this.world;
    this.world = undefined;
    await world?.server.close();
  }
  warmup(): void {
    // The first capture that needs Chrome reports startup failures.
    void (this.warmupResult ??= this.start()).catch(() => {});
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
    const angle = process.env.ASHFOX_CHROME_ANGLE || 'swiftshader';
    const child = spawn(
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
        '--user-data-dir=' + this.profile,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    );
    this.child = child;
    const pipe = (this.pipe = child.stdio[3] as Writable);
    this.shutdown = chromeShutdown(child, () => {
      pipe.write(JSON.stringify({ id: ++this.serial, method: 'Browser.close' }) + '\0', (error) => {
        if (error) child.kill('SIGTERM');
      });
    });
    pipe.on('error', (error) => this.fail(error));
    (child.stdio[4] as Readable).on('data', (chunk) => {
      const frames = this.frameBuffer.push(chunk);
      if (frames === null) {
        this.fail(new Error('Renderer response exceeds 96 MiB'));
        void this.close();
        return;
      }
      for (const data of frames) this.handleFrame(data);
    });
    child.once('error', (error) => this.fail(error));
    child.once('exit', () => this.fail(new Error('Renderer process exited')));
    try {
      if (this.options?.observerBundle !== null) {
        this.session = (await this.openTarget('start')).sessionId;
        await this.installObserver();
      }
      void traceRender('browser ready');
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  private async installObserver(): Promise<void> {
    await this.evaluateIn(this.session, SET_CSP_EXPRESSION, 'csp');
    await this.evaluateIn(
      this.session,
      this.options?.observerBundle ?? ASHFOX_OBSERVER_BUNDLE,
      'observer',
    );
  }
  private async navigateIn(sessionId: string, url: string): Promise<void> {
    await this.call('Page.enable', {}, sessionId, 'navigate');
    const key = `${sessionId}:Page.loadEventFired`;
    let clearEvent = (): void => {};
    const loaded = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventWaiters.delete(key);
        reject(
          new BuildFailure(
            'capture.timeout',
            `Chrome event Page.loadEventFired (navigate) exceeded ${CHROME_COMMAND_TIMEOUT_SECONDS} seconds`,
            3,
          ),
        );
        void this.close();
      }, CHROME_COMMAND_TIMEOUT_SECONDS * 1000);
      clearEvent = () => {
        clearTimeout(timer);
        this.eventWaiters.delete(key);
      };
      this.eventWaiters.set(key, { resolve, reject, timer });
    });
    loaded.catch(() => {});
    try {
      const result = await this.call('Page.navigate', { url }, sessionId, 'navigate');
      if (typeof result.errorText === 'string' && result.errorText.length > 0) {
        throw new BuildFailure(
          'capture.render',
          'Chrome command Page.navigate (navigate) failed',
          3,
        );
      }
    } catch (error) {
      clearEvent();
      throw error;
    }
    await loaded;
  }
  private handleFrame(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return this.fail(new Error(`Malformed renderer CDP frame: ${detail}`));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return this.fail(new Error('Malformed renderer CDP frame: expected JSON object'));
    }
    const reply = parsed as Reply;
    if (reply.id === undefined) {
      if (!reply.method || !reply.sessionId) return;
      const key = `${reply.sessionId}:${reply.method}`;
      const waiter = this.eventWaiters.get(key);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.eventWaiters.delete(key);
      return waiter.resolve();
    }
    const pending = this.pending.get(reply.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(reply.id);
    if (reply.error) pending.reject(new Error(reply.error.message));
    else pending.resolve(reply.result ?? {});
  }
  private fail(error: Error): void {
    rejectWaiters(this.pending, error);
    rejectWaiters(this.eventWaiters, error);
  }
  private call(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
    phase = 'cdp',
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
            `Chrome command ${method} (${phase}) exceeded ${CHROME_COMMAND_TIMEOUT_SECONDS} seconds`,
            3,
          ),
        );
        void this.close();
      }, CHROME_COMMAND_TIMEOUT_SECONDS * 1000);
      this.pending.set(id, { resolve, reject, timer });
      this.pipe!.write(
        JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0',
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
  private async evaluateIn(
    sessionId: string | undefined,
    expression: string,
    phase = 'evaluate',
  ): Promise<unknown> {
    const reply = await this.call(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
      phase,
    );
    if (reply.exceptionDetails)
      throw new BuildFailure('capture.render', JSON.stringify(reply.exceptionDetails), 3);
    return (reply.result as { value?: unknown } | undefined)?.value;
  }
  evaluate(expression: string): Promise<unknown> {
    return this.evaluateIn(this.session, expression);
  }
  private async openTarget(phase: string): Promise<{ targetId: string; sessionId: string }> {
    const target = await this.call('Target.createTarget', { url: 'about:blank' }, undefined, phase);
    const targetId = String(target.targetId);
    try {
      const attached = await this.call(
        'Target.attachToTarget',
        { targetId, flatten: true },
        undefined,
        phase,
      );
      const sessionId = String(attached.sessionId);
      await this.call('Runtime.enable', {}, sessionId, phase);
      return { targetId, sessionId };
    } catch (error) {
      await this.call('Target.closeTarget', { targetId }, undefined, 'close').catch(() => {});
      throw error;
    }
  }
  async withPage<T = unknown>(fn: (page: ChromePageSession) => Promise<T>): Promise<T> {
    await this.start();
    const { targetId, sessionId } = await this.openTarget('page');
    try {
      const page: ChromePageSession = {
        evaluate: <R = unknown>(expression: string) =>
          this.evaluateIn(sessionId, expression) as Promise<R>,
        cdp: (method: string, params: Record<string, unknown> = {}) =>
          this.call(method, params, sessionId),
        navigate: (url: string) => this.navigateIn(sessionId, url),
      };
      return await fn(page);
    } finally {
      await this.call('Target.closeTarget', { targetId }, undefined, 'close').catch(() => {});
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
    this.closing = (async () => {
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
    })()
      .finally(() => this.closeWorldAssets())
      .finally(() => {
        this.closing = undefined;
      });
    return this.closing;
  }
}

/** Runs one capture callback against a ChromeRenderer bound to an AbortSignal and always closes it. */
export const withChromeRenderer = async <T>(
  signal: AbortSignal,
  run: (renderer: ChromeRenderer) => Promise<T>,
): Promise<T> => {
  const renderer = new ChromeRenderer();
  const interrupt = () => renderer.interrupt();
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    return await run(renderer);
  } finally {
    signal.removeEventListener('abort', interrupt);
    await renderer.close();
  }
};
