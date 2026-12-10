import assert from 'node:assert/strict';
import { formatGlbSpecs } from '../../../scripts/landing/build/specs.js';
import { localeRegistry } from '../src/locales.mjs';
import { siteMessages } from '../src/messages.mjs';
import { initInspector } from '../src/studio/inspector.js';
import { highlightAshfox } from '../src/studio/highlight.js';
import { renderAssetsPage } from '../src/templates/assets.mjs';

const entry = (id) => ({
  id,
  domain: 'model',
  sourcePath: `showcase/${id}.ashfox`,
  sourceHref: `/source/${id}.ashfox`,
});
const element = () => {
  const handlers = new Map();
  return {
    dataset: {},
    textContent: '',
    disabled: false,
    hidden: false,
    setAttribute() {},
    addEventListener: (type, fn) => handlers.set(type, fn),
    // Bypass DOM disabled/hidden behavior to exercise the event guard too.
    click: () => handlers.get('click')?.(),
  };
};

const inspectorElements = () => {
  const code = element();
  const button = element();
  const raw = element();
  const retry = element();
  const specs = element();
  const specRows = [];
  const specsTable = {
    set innerHTML(_value) {
      specRows.length = 0;
    },
    append: (dt, dd) => specRows.push([dt.textContent, dd.textContent]),
  };
  const elements = new Map([
    ['[data-studio-inspector]', element()],
    ['[data-inspector-code]', code],
    ['[data-copy-asset-source]', button],
    ['[data-source-raw]', raw],
    ['[data-source-retry]', retry],
    ['[data-inspector-specs]', specs],
    ['[data-specs-table]', specsTable],
  ]);
  const root = {
    querySelector: (selector) => elements.get(selector) ?? null,
    querySelectorAll: () => [],
  };
  return { root, code, button, raw, retry, specs, specRows };
};

const withInspector = async (locale, exercise, { deferClipboard = false } = {}) => {
  const copy = siteMessages(locale);
  const requests = [];
  const writes = [];
  const pendingWrites = [];
  const flashTimers = [];
  const globals = {
    fetch: (href) => new Promise((resolve, reject) => requests.push({ href, resolve, reject })),
    navigator: {
      clipboard: {
        writeText: async (text) => {
          writes.push(text);
          if (deferClipboard) await new Promise((resolve) => pendingWrites.push(resolve));
        },
      },
    },
    window: { clearTimeout() {}, setTimeout: (fn) => flashTimers.push(fn) },
    document: { createElement: element },
  };
  const descriptors = Object.keys(globals).map((key) => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key),
  ]);
  try {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    const { root, ...fixture } = inspectorElements();
    const inspector = initInspector(root, { lang: locale.code, copy });
    await exercise({
      ...fixture,
      inspector,
      copy,
      requests,
      writes,
      pendingWrites,
      flashTimers,
    });
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
};

const exerciseByteSizes = async ({ inspector, copy, specs, specRows, requests }, locale) => {
  const cases = [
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
  for (const [i, [byteLength, expected]] of cases.entries()) {
    const asset = { ...entry('size'), meta: { byteLength, triangles: 10, clips: [] } };
    asset.specs = formatGlbSpecs(asset, asset.meta);
    const pending = inspector.render(asset);
    if (i === 0) requests[0].resolve(new Response(''));
    await pending;
    assert.equal(specs.textContent, asset.specs[locale.code]);
    assert.equal(specs.textContent.split(' · ').at(-1), expected);
    assert.deepEqual(
      specRows.filter(([label]) => label === copy.specSize),
      [[copy.specSize, expected]],
    );
    assert.equal(asset.meta.byteLength, byteLength, 'formatting must not change numeric metadata');
  }
  assert.equal(requests.length, 1, 'the common source is cached');
};

const assertBlocked = async ({ button, copy, writes }) => {
  const before = writes.length;
  assert.equal(button.disabled, true);
  await button.click();
  assert.equal(writes.length, before, 'a blocked click must never reach the clipboard');
  assert.equal(button.textContent, copy.copy, 'a blocked click must never flash Copied');
};

const exerciseFailure = async (fixture) => {
  const { inspector, copy, code, button, raw, retry, requests, writes } = fixture;
  const asset = entry('fox');
  await assertBlocked(fixture);
  const pending = inspector.render(asset);
  assert.equal(code.textContent, copy.loadingSource);
  raw.click();
  assert.equal(code.textContent, copy.loadingSource, 'raw toggle does not reinterpret status');
  await assertBlocked(fixture);
  requests[0].resolve(new Response('server error', { status: 503 }));
  await pending;
  assert.equal(retry.hidden, false);
  await assertBlocked(fixture);

  const network = inspector.render(asset);
  assert.equal(retry.hidden, true);
  await assertBlocked(fixture);
  requests[1].reject(new Error('offline'));
  await network;
  assert.equal(retry.hidden, false);
  await assertBlocked(fixture);

  const body = retry.click();
  requests[2].resolve({
    ok: true,
    text: async () => {
      throw new Error('broken body');
    },
  });
  await body;
  await assertBlocked(fixture);

  const recovery = retry.click();
  const text = '  ashfox 1\r\n// 폭스\n\n  ';
  requests[3].resolve(new Response(text));
  await recovery;
  assert.equal(button.disabled, false);
  assert.equal(retry.hidden, true);
  assert.equal(code.textContent, text);
  raw.click();
  assert.equal(code.innerHTML, highlightAshfox(text));
  await button.click();
  assert.deepEqual(writes, [text], 'highlight mode copies the exact original source');
  assert.equal(button.textContent, copy.copied);
  raw.click();
  assert.equal(code.textContent, text);
  await button.click();
  assert.deepEqual(writes, [text, text]);
  await inspector.render(asset);
  assert.equal(code.textContent, text);
  assert.deepEqual(
    requests.map(({ href }) => href),
    Array(4).fill(asset.sourceHref),
  );
};

const exerciseStale = async (fixture) => {
  const { inspector, copy, code, button, raw, retry, requests, writes } = fixture;
  const first = entry('fox');
  const second = entry('wolf');
  raw.click();
  const older = inspector.render(first);
  const other = inspector.render(second);
  const latest = inspector.render(first);
  requests[1].reject(new Error('stale failure'));
  await other;
  assert.equal(code.textContent, copy.loadingSource);
  assert.equal(retry.hidden, true);
  await assertBlocked(fixture);

  // Even an empty successful body is ready, copyable, and cacheable.
  requests[2].resolve(new Response(''));
  await latest;
  assert.equal(button.disabled, false);
  assert.equal(code.textContent, '');
  await button.click();
  assert.deepEqual(writes, ['']);
  requests[0].resolve(new Response('stale success'));
  await older;
  assert.equal(code.textContent, '');
  await inspector.render(first);
  assert.equal(requests.length, 3, 'latest successful response stays cached');
  await button.click();
  assert.deepEqual(writes, ['', '']);

  const reselect = inspector.render(second);
  assert.equal(requests.length, 4, 'stale failed response was not cached');
  await assertBlocked(fixture);
  requests[3].resolve(new Response('second source\n'));
  await reselect;
  assert.equal(code.textContent, 'second source\n');
  await button.click();
  assert.deepEqual(writes, ['', '', 'second source\n']);
};

const exerciseDeferredClipboard = async (fixture) => {
  const { inspector, copy, button, requests, writes, pendingWrites, flashTimers } = fixture;
  const first = entry('fox');
  const second = entry('wolf');
  const prime = inspector.render(second);
  requests[0].resolve(new Response('second source'));
  await prime;
  const initial = inspector.render(first);
  requests[1].resolve(new Response('first source'));
  await initial;

  const pending = button.click();
  await inspector.render(second);
  assert.equal(requests.length, 2, 'the second source is already cached');
  assert.equal(button.disabled, false);
  pendingWrites[0]();
  await pending;
  assert.equal(button.textContent, copy.copy, 'a stale copy must not flash on the ready asset');
  assert.equal(flashTimers.length, 0, 'a stale copy must not schedule a success flash');

  await inspector.render(first);
  const older = button.click();
  await inspector.render(second);
  const newer = button.click();
  pendingWrites[2]();
  await newer;
  assert.equal(button.textContent, copy.copied);
  assert.equal(flashTimers.length, 1);
  pendingWrites[1]();
  await older;
  assert.equal(button.textContent, copy.copied, 'a stale copy must preserve newer feedback');
  assert.equal(flashTimers.length, 1, 'a stale copy must not restart the newer flash');
  assert.deepEqual(writes, ['first source', 'first source', 'second source']);
};

for (const locale of localeRegistry.locales) {
  const html = renderAssetsPage({
    assets: {
      css: '/style.css',
      js: '/site.js',
      viewerJs: '/viewer.js',
      social: { landing: '/social.png' },
    },
    catalog: [entry('fox')],
    config: { siteOrigin: 'https://ashfox.io' },
    locale,
  });
  assert.match(html, /<button[^>]*data-copy-asset-source disabled>/u);
  assert.match(html, /<button[^>]*data-source-retry hidden>/u);
  await withInspector(locale, exerciseFailure);
  await withInspector(locale, exerciseStale);
  await withInspector(locale, exerciseDeferredClipboard, { deferClipboard: true });
  await withInspector(locale, (fixture) => exerciseByteSizes(fixture, locale));
}
console.log('inspector source and byte size tests passed');
