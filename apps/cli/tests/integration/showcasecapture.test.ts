import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHROME_COMMAND_TIMEOUT_SECONDS, ChromeRenderer } from '../../src/observe/chrome';
import { assertShowcaseFrame, captureSize } from './support/worldframe';
import { checkWorldQuantAndDraws } from '../../../../packages/engine-core/src/audit/world/chunkPerf';
import { checkChunkDrawBudget } from '../../../../packages/engine-core/src/audit/world/drawBudget';
import { verifyChunkBytes } from './support/graphics';
import { SHOWCASE, roundRobinPart, showcaseWorldFiles } from './support/showcaseslice';
import { captureWorldFrames, declaredWorldShot, type WorldShot } from './support/worldcapture';

const countSourceFiles = (): number => {
  const excluded = new Set(['dist', '.ashfox-cache', '.ashfox-cache-domains']);
  return fs.readdirSync(SHOWCASE, { recursive: true, withFileTypes: true }).filter((entry) => {
    const relative = path.relative(SHOWCASE, entry.parentPath);
    return !entry.isDirectory() && !excluded.has(relative.split(path.sep)[0]!);
  }).length;
};

const captureFile = async (file: string, maxEdge?: number) => {
  const names = ['harbor_panorama', 'alley_night', 'dock_day'];
  const shots: WorldShot[] = [];
  const frames = await captureWorldFrames(
    file,
    (prepared) => {
      assert.equal(prepared.product?.kind, 'world');
      const { world, bundle } = prepared.product;
      assert.equal(bundle.chunks.length, world.heightfield.chunksPerAxis ** 2, file);
      for (const chunk of bundle.chunks)
        verifyChunkBytes(chunk.glbBytes.byteLength, bundle.chunkSize);
      for (const { gate } of [
        checkChunkDrawBudget(world, bundle),
        checkWorldQuantAndDraws(bundle),
      ]) {
        assert.ok(gate.passed, file + ' ' + gate.message);
      }
      for (const name of names) shots.push(captureSize(declaredWorldShot(prepared, name), maxEdge));
      return shots;
    },
    { auditGraphics: true },
  );
  assert.equal(frames.length, names.length);
  frames.forEach((frame, i) => assertShowcaseFrame(frame, shots[i]!, file + ' ' + names[i]));
  assert.ok(!frames[0]!.equals(frames[1]!), file + ' returned identical camera frames');
};

const checkStalledCommand = async (): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-stall-'));
  const pidFile = path.join(dir, 'chrome.pid');
  const script = path.join(dir, 'fake-chrome');
  const prevChrome = process.env.ASHFOX_CHROME_PATH;
  const prevSetTimeout = globalThis.setTimeout;
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const out = fs.createWriteStream(null, { fd: 4 });
let buf = '';
fs.createReadStream(null, { fd: 3 }).on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let i;
  while ((i = buf.indexOf('\\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === 'Browser.close') return process.exit(0);
    if (msg.method === process.env.STALL_METHOD) continue;
    if (msg.method === 'Page.navigate') {
      const url = String(msg.params?.url ?? '');
      if (url.includes('early'))
        out.write(JSON.stringify({ method: 'Page.loadEventFired', sessionId: msg.sessionId }) + '\\0');
      const res = url.includes('fail') ? { frameId: 'f1', errorText: 'net::ERR_SECRET_ERROR' } : {};
      out.write(JSON.stringify({ id: msg.id, result: res }) + '\\0');
      if (!url.includes('fail') && process.env.STALL_METHOD !== 'Page.loadEventFired')
        out.write(JSON.stringify({ method: 'Page.loadEventFired', sessionId: msg.sessionId }) + '\\0');
      continue;
    }
    const res = msg.method === 'Target.createTarget' ? { targetId: 't1' }
      : msg.method === 'Target.attachToTarget' ? { sessionId: 's1' } : {};
    out.write(JSON.stringify({ id: msg.id, result: res }) + '\\0');
  }
});\n`,
    { mode: 0o755 },
  );
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) =>
    prevSetTimeout(
      fn,
      ms === CHROME_COMMAND_TIMEOUT_SECONDS * 1000 ? 250 : ms,
      ...args,
    )) as typeof setTimeout;
  try {
    process.env.ASHFOX_CHROME_PATH = script;
    for (const row of [
      {
        stall: 'Runtime.evaluate',
        run: async (r: ChromeRenderer) => {
          await r.start();
          return r.evaluate('SECRET_PAYLOAD_DO_NOT_LOG');
        },
        code: 'capture.timeout',
        want: /Runtime\.evaluate \(evaluate\)/,
      },
      {
        stall: 'Page.loadEventFired',
        run: (r: ChromeRenderer) => r.withPage((p) => p.navigate('http://127.0.0.1/SECRET')),
        code: 'capture.timeout',
        want: /Page\.loadEventFired \(navigate\)/,
      },
      {
        stall: '',
        run: (r: ChromeRenderer) => r.withPage((p) => p.navigate('http://127.0.0.1/fail/SECRET')),
        code: 'capture.render',
        want: /Page\.navigate \(navigate\)/,
        follow: true,
      },
      {
        stall: '',
        run: (r: ChromeRenderer) =>
          r.withPage((p) => p.navigate('http://127.0.0.1/fail-early/SECRET')),
        code: 'capture.render',
        want: /Page\.navigate \(navigate\)/,
        follow: true,
      },
    ]) {
      process.env.STALL_METHOD = row.stall;
      const renderer = new ChromeRenderer({ observerBundle: null });
      await assert.rejects(
        () => row.run(renderer),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, row.code);
          assert.match(err.message, row.want);
          assert.doesNotMatch(err.message, /SECRET/);
          return true;
        },
      );
      if (row.follow) {
        assert.equal((Reflect.get(renderer, 'pending') as Map<unknown, unknown>).size, 0);
        assert.equal((Reflect.get(renderer, 'eventWaiters') as Map<unknown, unknown>).size, 0);
        await renderer.withPage((p) => p.navigate('http://127.0.0.1/ok'));
      }
      await renderer.close();
      assert.equal((Reflect.get(renderer, 'pending') as Map<unknown, unknown>).size, 0);
      assert.equal((Reflect.get(renderer, 'eventWaiters') as Map<unknown, unknown>).size, 0);
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    if (prevChrome === undefined) delete process.env.ASHFOX_CHROME_PATH;
    else process.env.ASHFOX_CHROME_PATH = prevChrome;
    delete process.env.STALL_METHOD;
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const main = async () => {
  await checkStalledCommand();
  const count = countSourceFiles();
  assert.ok(count < 512, `Showcase has ${count} files, expected fewer than 512`);
  const registry = require('./captureGroups.json') as Readonly<Record<string, string>>;
  const groups = Object.keys(registry).filter((key) => registry[key] === path.basename(__filename));
  const requested = process.env.ASHFOX_CAPTURE_GROUP;
  const worlds = showcaseWorldFiles();
  for (const group of requested ? [requested] : groups) {
    const index = groups.indexOf(group) + 1;
    assert.equal(group, 'showcase-' + index);
    const files = roundRobinPart(worlds, index, groups.length);
    for (const file of files) await captureFile(file, group === 'showcase-2' ? 160 : undefined);
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
