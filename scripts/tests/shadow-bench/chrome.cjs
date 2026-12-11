const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.BENCH_TMP;
const flags = process.argv.slice(2);
const chrome = spawn(
  process.env.ASHFOX_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  [
    '--headless=new',
    '--remote-debugging-pipe',
    '--enable-gpu',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--user-data-dir=' + fs.mkdtempSync(path.join(root, 'chrome-')),
    ...flags,
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] },
);
let buf = '',
  seq = 0;
const pending = new Map();
chrome.stdio[2].on('data', (chunk) => {
  if (process.env.CHROME_DEBUG) process.stderr.write(chunk);
});
chrome.stdio[4].setEncoding('utf8');
chrome.stdio[4].on('data', (data) => {
  buf += data;
  let n;
  while ((n = buf.indexOf('\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, n));
    buf = buf.slice(n + 1);
    const cb = pending.get(msg.id);
    if (cb) {
      pending.delete(msg.id);
      msg.error ? cb.reject(msg.error) : cb.resolve(msg.result);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error')
      console.error(msg.params.args);
  }
});
function call(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    chrome.stdio[3].write(
      JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0',
    );
  });
}
(async () => {
  try {
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Runtime.enable', {}, sessionId);
    if (process.env.BENCH_URL) {
      await call('Page.navigate', { url: process.env.BENCH_URL }, sessionId);
      for (let i = 0; i < 100; i++) {
        const r = await call(
          'Runtime.evaluate',
          { expression: 'typeof globalThis.runShadowBench' },
          sessionId,
        ).catch(() => null);
        if (r?.result?.value === 'function') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const result = await call(
        'Runtime.evaluate',
        { expression: 'globalThis.runShadowBench()', awaitPromise: true, returnByValue: true },
        sessionId,
      );
      if (result.exceptionDetails)
        throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      console.log(JSON.stringify(result.result.value, null, 2));
    } else {
      const r = await call(
        'Runtime.evaluate',
        {
          expression: `(()=>{const gl=document.createElement('canvas').getContext('webgl2'); if(!gl)return {error:'no webgl2'};const d=gl.getExtension('WEBGL_debug_renderer_info'); return {renderer:d?gl.getParameter(d.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER),vendor:d?gl.getParameter(d.UNMASKED_VENDOR_WEBGL):gl.getParameter(gl.VENDOR),timer:!!gl.getExtension('EXT_disjoint_timer_query_webgl2'),ext:gl.getSupportedExtensions()}})()`,
          returnByValue: true,
        },
        sessionId,
      );
      console.log(JSON.stringify(r.result.value, null, 2));
    }
  } finally {
    await call('Browser.close').catch(() => null);
    chrome.kill();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
  chrome.kill();
});
setTimeout(() => {
  console.error('Chrome benchmark timeout');
  chrome.kill();
  process.exit(1);
}, 600000).unref();
