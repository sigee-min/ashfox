import { CLI_BIN, withTempDir } from './support/observecheck';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseLastErrorJson, writeProbeWorld } from './support/multiviewworld';

type BlockedStage = 'warmup' | 'capture' | 'batch';

const writeStallingChromeScript = (root: string): string => {
  const script = path.join(root, 'fake-chrome.js');
  const shebang = process.execPath.includes(' ') ? '#!/usr/bin/env node' : `#!${process.execPath}`;
  fs.writeFileSync(
    script,
    `${shebang}
'use strict';
const fs = require('node:fs');
const stateFile = process.env.ASHFOX_FAKE_CHROME_STATE;
const blockedStage = process.env.ASHFOX_FAKE_CHROME_STAGE;
const input = fs.createReadStream('', { fd: 3 });
const output = fs.createWriteStream('', { fd: 4 });
const send = (payload) => output.write(JSON.stringify(payload) + '\\0');
let buf = '';
input.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  for (;;) {
    const idx = buf.indexOf('\\0');
    if (idx === -1) break;
    const raw = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const msg = JSON.parse(raw);
    const expr = msg.params?.expression ?? '';
    if ((blockedStage === 'warmup' && msg.method === 'Target.createTarget') ||
        (blockedStage === 'capture' && expr.startsWith('AshfoxObserver.capture(')) ||
        (blockedStage === 'batch' && expr === 'AshfoxObserver.waitBatch(2)')) {
      fs.writeFileSync(stateFile, String(process.pid));
      process.kill(process.ppid, 'SIGINT');
      continue;
    }
    if (msg.method === 'Target.createTarget') {
      send({ id: msg.id, result: { targetId: 'target-1' } });
    } else if (msg.method === 'Target.attachToTarget') {
      send({ id: msg.id, result: { sessionId: 'session-1' } });
    } else if (msg.method === 'Page.enable') {
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'Page.navigate') {
      send({ id: msg.id, result: {} });
      send({ method: 'Page.loadEventFired', sessionId: 'session-1' });
    } else if (msg.method === 'Runtime.enable') {
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'Runtime.evaluate') {
      const value = expr.startsWith('AshfoxObserver.capture(') ? 2 : expr === 'AshfoxObserver.waitBatch(1)' ? 1 : null;
      send({ id: msg.id, result: { result: { value } } });
    } else if (msg.method === 'Browser.close') {
      process.exit(0);
    }
  }
});
process.on('SIGTERM', () => process.exit(0));
`,
  );
  fs.chmodSync(script, 0o755);
  return script;
};

const checkSigint = async (
  world: string,
  fakeChrome: string,
  stage: BlockedStage,
): Promise<ReturnType<typeof parseLastErrorJson>> => {
  const root = path.dirname(fakeChrome);
  const stateFile = path.join(root, `chrome-${stage}.pid`);
  const outPng = path.join(root, `cancelled-${stage}.png`);
  // Fake Chrome sends SIGINT from the selected CDP request and leaves it pending.
  const child = spawn(
    process.execPath,
    [CLI_BIN, 'render', world, '--view', 'east_edge', '--output', outPng],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        ASHFOX_CHROME_PATH: fakeChrome,
        ASHFOX_FAKE_CHROME_STATE: stateFile,
        ASHFOX_FAKE_CHROME_STAGE: stage,
      },
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code));
  });
  assert.equal(status, 130, stderr);
  const diagnostic = parseLastErrorJson(stderr);
  assert.equal(diagnostic.error.code, 'observe.cancelled');
  assert.equal(diagnostic.error.message, 'Cancelled');
  assert.ok(!fs.existsSync(outPng), 'cancelled render must not write output');
  const pid = Number(fs.readFileSync(stateFile, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.throws(
    () => process.kill(pid, 0),
    { code: 'ESRCH' },
    `fake Chrome pid ${pid} leaked after SIGINT during ${stage}`,
  );
  return diagnostic;
};

void withTempDir('ashfox-multiview-', async (root) => {
  const world = writeProbeWorld(root);
  const fakeChrome = writeStallingChromeScript(root);
  // The stages share no output, so they run beside each other.
  const [warmupCancellation, captureCancellation, batchCancellation] = await Promise.all(
    (['warmup', 'capture', 'batch'] as const).map((stage) => checkSigint(world, fakeChrome, stage)),
  );
  assert.deepEqual(warmupCancellation, captureCancellation);
  assert.deepEqual(batchCancellation, captureCancellation);
});
