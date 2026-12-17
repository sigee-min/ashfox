import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatGlbSpecs } from '../../../scripts/landing/build/specs.js';
import { localeRegistry } from '../src/locales.mjs';
import { siteMessages } from '../src/messages.mjs';
import { renderAssetsPage } from '../src/templates/assets.mjs';

const require = createRequire(import.meta.url);
const siteDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
require('../../../scripts/tests/tsRegister.js').register();
const { ChromeRenderer } = require('../../../apps/cli/src/observe/chrome.ts');
const { serveStaticFile } = require('../../../scripts/shared/staticServer.js');

// 1. Pure data: byte-size formatting contract & SSR template attributes across locales.
const byteCases = [
  [1, '1 B'],
  [512, '512 B'],
  [1023, '1023 B'],
  [1024, '1 KB'],
  [1025, '1 KB'],
  [1535, '1 KB'],
  [1536, '2 KB'],
  [1048575, '1024 KB'],
  [1048576, '1.0 MB'],
  [1048577, '1.0 MB'],
  [1572864, '1.5 MB'],
  [0, '—'],
  [-1, '—'],
  [1.5, '—'],
  [Number.MAX_SAFE_INTEGER + 1, '—'],
  [NaN, '—'],
  [Infinity, '—'],
  [-Infinity, '—'],
  [null, '—'],
  [undefined, '—'],
  ['1024', '—'],
];
for (const locale of localeRegistry.locales) {
  for (const [byteLength, expected] of byteCases) {
    const asset = { domain: 'model', meta: { byteLength, triangles: 10, clips: [] } };
    const specs = formatGlbSpecs(asset, asset.meta);
    assert.equal(specs[locale.code].split(' · ').at(-1), expected, `${locale.code} ${byteLength}`);
    assert.equal(asset.meta.byteLength, byteLength, 'formatting must not mutate byteLength');
  }
  const world = {
    id: 'bay',
    domain: 'world',
    sourcePath: 'docs/showcase/bay.ashfox',
    sourceHref: '/source/bay.ashfox',
    outputHref: '/media/catalog/worlds/bay/bay.world.json',
    downloadHref: '/media/catalog/worlds/bay.zip',
  };
  const html = renderAssetsPage({
    assets: {
      css: '/style.css',
      js: '/site.js',
      viewerJs: '/viewer.js',
      social: { landing: '/social.png' },
    },
    catalog: [world],
    config: { siteOrigin: 'https://preview.test:8443' },
    locale,
  });
  assert.match(html, /<button[^>]*data-copy-asset-source disabled>/u);
  assert.match(html, /<button[^>]*data-source-retry hidden>/u);
  assert.ok(html.includes(`data-inspector-download href="${world.downloadHref}"`));
}

// 2. Real Chrome Studio inspector: source load failure/retry/recovery, stale race, raw/highlight,
//    world camera panel editing (with large terrain & nested comments), and real browser clipboard.
const modes = new Map();
const counts = new Map();
const held = new Map();
const waiters = [];
const notify = () => {
  for (const fn of waiters.splice(0)) fn();
};
const waitHeld = (p, count = 1) =>
  new Promise((resolve, reject) => {
    if ((held.get(p)?.length ?? 0) >= count) return resolve();
    const t = setTimeout(
      () => reject(new Error(`Timed out waiting for held ${p} (${count})`)),
      15000,
    );
    const check = () => {
      if ((held.get(p)?.length ?? 0) < count) return waiters.push(check);
      clearTimeout(t);
      resolve();
    };
    waiters.push(check);
  });

const cameraWorldSource =
  'ashfox 1 world bay { terrain { nested { label = "}"; /* } */ points = (' +
  '-123456.789, 123456.789, '.repeat(4096) +
  '0); } // {\n}\n' +
  '  preview closeup { camera { preset = portrait_subject; fov = 54; } }\n' +
  '  preview near { camera { focus /* } */ = auto_center; fov = 54.123456789012345; } }\n' +
  '  preview far { camera { focus = distance; } }\n}';

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  if (pathname.startsWith('/__ctrl/')) {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const cmd = pathname.slice(8);
    if (cmd === 'mode') modes.set(body.path, body.mode);
    else if (cmd === 'clear') modes.delete(body.path);
    else if (cmd === 'counts') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(Object.fromEntries(counts)));
      return;
    } else if (cmd === 'wait-held') await waitHeld(body.path, body.count ?? 1);
    else if (cmd === 'release') {
      const q = held.get(body.path) || [];
      const item = body.first ? q.shift() : q.pop();
      if (item) {
        if (body.status === 503) item.res.writeHead(503).end('server error');
        else if (body.text !== undefined)
          item.res
            .writeHead(200, {
              'content-type': 'text/plain; charset=utf-8',
              'cache-control': 'no-store',
            })
            .end(body.text);
        else serveStaticFile(item.req, item.res, { rootDir: siteDist, pathname: body.path });
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  counts.set(pathname, (counts.get(pathname) || 0) + 1);
  const mode = modes.get(pathname);
  if (mode === '503') return void res.writeHead(503).end('server error');
  if (mode === 'drop') return void req.socket.destroy();
  if (mode === 'camera')
    return void res
      .writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      .end(cameraWorldSource);
  if (mode === 'hold') {
    const q = held.get(pathname) || [];
    q.push({ req, res });
    held.set(pathname, q);
    notify();
    return;
  }
  serveStaticFile(req, res, { rootDir: siteDist, pathname, cacheControl: 'no-store' });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const chrome = new ChromeRenderer({ observerBundle: null });

try {
  const enCopy = siteMessages(localeRegistry.locales[0]);
  const res = await chrome.withPage(async (page) => {
    await page.cdp('Browser.grantPermissions', {
      origin: baseUrl,
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    });
    await page.navigate(`${baseUrl}/assets/?fastLayout=1`);
    return page.evaluate(`(async (copy) => {
      const q = (s) => document.querySelector(s);
      const qa = (s) => [...document.querySelectorAll(s)];
      const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
      const ok = (c, m) => { if (!c) throw new Error(m); };
      const until = async (fn, m, n = 250) => {
        for (let i = 0; i < n; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
        throw new Error('Timeout: ' + m);
      };
      const ctrl = (cmd, body) => fetch('/__ctrl/' + cmd, { method: 'POST', body: JSON.stringify(body || {}) }).then((r) => r.json());
      const errors = [];
      window.addEventListener('error', (e) => errors.push(e.message || 'error'));
      window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
      const open = (id) => {
        if (q('[data-studio-app]').dataset.studioMode === 'stage') q('[data-studio-back]').click();
        q('[data-gallery-card="' + id + '"]').click();
      };
      const code = q('[data-inspector-code]');
      const copyBtn = q('[data-copy-asset-source]');
      const retryBtn = q('[data-source-retry]');
      const rawBtn = q('[data-source-raw]');
      const camera = q('[data-camera-panel]');
      const promptBtn = q('[data-copy-asset-prompt]');

      // 2a. 503 failure -> network drop -> retry recovery -> highlight/raw toggle -> real clipboard.
      const spriteSrc = '/showcase/assets/sprites/enamel_meter.ashfox';
      await ctrl('mode', { path: spriteSrc, mode: '503' });
      open('enamel_meter');
      await until(() => !retryBtn.hidden, '503 revealed retry');
      eq(copyBtn.disabled, true, 'copy disabled on 503');

      await ctrl('mode', { path: spriteSrc, mode: 'drop' });
      retryBtn.click();
      await until(() => !retryBtn.hidden, 'network drop revealed retry');
      eq(copyBtn.disabled, true, 'copy disabled on network drop');

      await ctrl('clear', { path: spriteSrc });
      retryBtn.click();
      await until(() => !copyBtn.disabled && retryBtn.hidden, 'retry recovered source');
      ok(code.querySelector('.code-line'), 'syntax-highlighted lines rendered');
      copyBtn.click();
      await until(() => copyBtn.textContent === copy.copied, 'copy flashed Copied');
      const clip1 = await navigator.clipboard.readText();
      ok(clip1.includes('ashfox 1'), 'clipboard holds exact source');
      rawBtn.click();
      eq(code.textContent, clip1, 'raw mode shows exact source text');
      const c1 = (await ctrl('counts'))[spriteSrc];
      open('enamel_meter');
      await new Promise((r) => setTimeout(r, 40));
      eq((await ctrl('counts'))[spriteSrc], c1, 'cached source reused on revisit');

      // 2b. Stale response race: older slow success & middle 503 failure cannot clobber latest asset or poison cache.
      const pouchSrc = '/showcase/assets/sprites/seed_pouch.ashfox';
      const panelSrc = '/showcase/assets/sprites/stitched_panel.ashfox';
      await ctrl('mode', { path: pouchSrc, mode: 'hold' });
      await ctrl('mode', { path: panelSrc, mode: 'hold' });
      open('seed_pouch');
      await ctrl('wait-held', { path: pouchSrc });
      open('stitched_panel');
      await ctrl('wait-held', { path: panelSrc });
      open('reed_mat');
      await until(() => !copyBtn.disabled && code.textContent.includes('reed_mat'), 'reed_mat loaded');
      const reedText = code.textContent;
      await ctrl('release', { path: panelSrc, status: 503, first: true });
      await ctrl('release', { path: pouchSrc, text: 'stale-older\\n', first: true });
      await new Promise((r) => setTimeout(r, 60));
      eq(retryBtn.hidden, true, 'stale middle 503 did not show retry');
      eq(code.textContent, reedText, 'stale older response ignored');
      await ctrl('clear', { path: pouchSrc });
      await ctrl('clear', { path: panelSrc });
      const beforeReopen = (await ctrl('counts'))[pouchSrc];
      open('seed_pouch');
      await until(() => !copyBtn.disabled && code.textContent.includes('seed_pouch'), 'reopened seed_pouch loaded fresh');
      eq((await ctrl('counts'))[pouchSrc], beforeReopen + 1, 'stale response was not cached');

      // 2c. World camera panel: large terrain + nested comments, design copy, field edits & stale control guard.
      const worldSrc = '/showcase/assets/worlds/dawn_salt_flats.ashfox';
      await ctrl('mode', { path: worldSrc, mode: 'camera' });
      open('dawn_salt_flats');
      await until(() => !camera.hidden && camera.querySelector('select'), 'camera panel visible');
      const camSelect = (lbl) => [...camera.querySelectorAll('label')].find((l) => l.textContent.trim().startsWith(lbl))?.querySelector('select');
      const camInput = (key) => camera.querySelector('input[aria-label="' + key + '"]');
      const setVal = (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
      setVal(camSelect('Preview'), 'closeup');
      eq(camInput('preset').value, 'portrait_subject', 'closeup preset loaded');
      setVal(camSelect('Preview'), 'default');
      setVal(camSelect('Camera design'), 'closeup');
      eq(camInput('preset').value, 'portrait_subject', 'design copied preset');
      setVal(camInput('preset'), 'harbor_portrait');
      setVal(camSelect('focus'), 'subject');
      setVal(camSelect('quality'), 'high');
      setVal(camInput('look'), 'bay_sunset');
      ok(code.textContent.includes('fov = 54;'), 'preserved unparsed fov field');
      ok(/preset = harbor_portrait;/.test(code.textContent) && /focus = subject;/.test(code.textContent), 'edited camera fields applied');
      ok(/quality = high;/.test(code.textContent) && /look = bay_sunset;/.test(code.textContent), 'edited quality & look applied');
      const staleFocus = camSelect('focus');
      const editedSource = code.textContent;
      q('[data-studio-back]').click();
      open('dawn_salt_flats');
      eq(code.textContent, editedSource, 're-selecting world keeps cached camera edits');
      // Switching to another asset and mutating a detached stale control cannot edit the new source.
      open('enamel_meter');
      await until(() => camera.hidden, 'non-world hides camera panel');
      staleFocus.value = 'distance';
      staleFocus.dispatchEvent(new Event('change', { bubbles: true }));
      ok(code.textContent.includes('ashfox 1') && !code.textContent.includes('distance'), 'stale control ignored');

      // 2d. Prompt copy & Use snippet copy match & leave no leaked temporary textarea.
      promptBtn.click();
      await until(() => promptBtn.textContent === copy.copied, 'prompt copied');
      const promptClip = await navigator.clipboard.readText();
      ok(promptClip.includes('/agent.md') && promptClip.includes(spriteSrc), 'prompt includes agent.md & source URL');
      q('[data-inspector-tab="use"]').click();
      const useCopy = qa('[data-use-snippets] button')[0];
      ok(useCopy, 'use snippet copy button present');
      useCopy.click();
      await until(() => useCopy.textContent === copy.copied, 'use snippet copied');
      eq(await navigator.clipboard.readText(), promptClip, 'use card and prompt button copy same prompt');
      eq(document.querySelectorAll('textarea').length, 0, 'no temporary clipboard textarea leaked');
      eq(errors.length, 0, 'zero inspector page errors: ' + errors.join('; '));
      return { ok: true };
    })(${JSON.stringify(enCopy)})`);
  });
  assert.equal(res.ok, true);
  console.log('inspector: pure specs/SSR + real Chrome source/camera/clipboard verified');
} finally {
  await chrome.close();
  for (const list of held.values()) for (const { res } of list) res.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
