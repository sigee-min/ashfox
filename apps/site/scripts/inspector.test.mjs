import { exerciseCamera, element } from './inspectorFixture.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { formatGlbSpecs } from '../../../scripts/landing/build/specs.js';
import { localeRegistry } from '../src/locales.mjs';
import { siteMessages } from '../src/messages.mjs';
import { initInspector } from '../src/studio/inspector.js';
import { highlightAshfox } from '../src/studio/highlight.js';
import { renderAssetsPage } from '../src/templates/assets.mjs';

const shellSource = readFileSync(new URL('../src/site.js', import.meta.url), 'utf8');
const agentGuideUrl = 'https://preview.test:8443/agent.md';

const initShell = (globals) => {
  Object.assign(globals.document, {
    body: { dataset: { siteCopy: '{}', agentGuideUrl }, ...globals.document.body },
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  runInNewContext(shellSource, globals);
};

const entry = (id) => ({
  id,
  domain: 'model',
  sourcePath: `docs/showcase/${id}.ashfox`,
  sourceHref: `/source/${id}.ashfox`,
  outputHref: `/media/catalog/${id}.glb`,
  downloadHref: `/media/catalog/${id}.glb`,
});
const inspectorElements = () => {
  const download = element();
  const camera = element();
  const code = element();
  const button = element();
  const raw = element();
  const retry = element();
  const specs = element();
  const prompt = element();
  const useList = element();
  const specRows = [];
  const specsTable = {
    set innerHTML(_value) {
      specRows.length = 0;
    },
    append: (dt, dd) => specRows.push([dt.textContent, dd.textContent]),
  };
  const elements = new Map([
    ['[data-studio-inspector]', element()],
    ['[data-inspector-download]', download],
    ['[data-inspector-code]', code],
    ['[data-camera-panel]', camera],
    ['[data-copy-asset-source]', button],
    ['[data-copy-asset-prompt]', prompt],
    ['[data-use-snippets]', useList],
    ['[data-source-raw]', raw],
    ['[data-source-retry]', retry],
    ['[data-inspector-specs]', specs],
    ['[data-specs-table]', specsTable],
  ]);
  const root = {
    querySelector: (selector) => elements.get(selector) ?? null,
    querySelectorAll: () => [],
  };
  return { root, download, camera, code, button, raw, retry, specs, specRows, prompt, useList };
};

const timerFixture = () => {
  const flashTimers = [];
  const clearedTimers = new Set();
  const window = {
    clearTimeout: (id) => clearedTimers.add(id),
    setTimeout: (fn) => {
      const id = flashTimers.length + 1;
      flashTimers.push(() => {
        if (!clearedTimers.has(id)) fn();
      });
      return id;
    },
  };
  return { window, flashTimers };
};

const withInspector = async (locale, exercise, { deferClipboard = false } = {}) => {
  const copy = siteMessages(locale);
  const requests = [];
  const writes = [];
  const pendingWrites = [];
  const { window, flashTimers } = timerFixture();
  const globals = {
    fetch: (href) => new Promise((resolve, reject) => requests.push({ href, resolve, reject })),
    navigator: {
      clipboard: {
        writeText: async (text) => {
          writes.push(text);
          if (deferClipboard) {
            await new Promise((resolve, reject) => {
              pendingWrites.push((error) => (error ? reject(error) : resolve()));
            });
          }
        },
      },
    },
    window,
    document: { createElement: element },
  };
  const descriptors = Object.keys(globals).map((key) => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key),
  ]);
  try {
    initShell(globals);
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
      navigator: globals.navigator,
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

const exerciseCopyOverlap = async (fixture, btn, label, switchAsset) => {
  const { copy, pendingWrites, flashTimers } = fixture;
  const denied = new Error('Permission denied');
  for (const error of [undefined, denied]) {
    const before = flashTimers.length;
    const older = btn.click();
    if (switchAsset) await switchAsset();
    const newer = btn.click();
    pendingWrites.at(-1)(error);
    await newer;
    const feedback = error ? copy.retry : copy.copied;
    const title = error ? copy.copyFailed : '';
    assert.equal(btn.textContent, feedback);
    pendingWrites.at(-2)(error ? undefined : denied);
    await older;
    assert.equal(btn.textContent, feedback, 'a superseded attempt cannot replace feedback');
    assert.equal(btn.title, title);
    assert.equal(flashTimers.length, before + Number(!error));
    if (!error) {
      flashTimers.at(-1)();
      assert.equal(btn.textContent, label, 'the newer success timer must survive');
    }
  }
};

const exerciseDeferredClipboard = async (fixture) => {
  const { inspector, copy, button, prompt, useList, requests, pendingWrites, flashTimers } =
    fixture;
  const first = entry('fox');
  const second = entry('wolf');
  for (const asset of [second, first]) {
    const ready = inspector.render(asset);
    requests.at(-1).resolve(new Response(`${asset.id} source`));
    await ready;
  }

  for (const [btn, label] of [
    [button, copy.copy],
    [prompt, copy.studioCopyPrompt],
  ]) {
    for (const reselect of [false, true]) {
      for (const error of [undefined, new Error('Permission denied')]) {
        await inspector.render(first);
        const pending = btn.click();
        await inspector.render(second);
        if (reselect) await inspector.render(first);
        pendingWrites.at(-1)(error);
        await pending;
        assert.equal(btn.textContent, label, 'an earlier render cannot change feedback');
        assert.equal(btn.title, '');
      }
    }
    assert.equal(flashTimers.length, 0);
  }
  assert.equal(requests.length, 2, 'both sources are cached');
  await exerciseCopyOverlap(fixture, button, copy.copy, () => inspector.render(second));
  await exerciseCopyOverlap(fixture, button, copy.copy);
  await exerciseCopyOverlap(fixture, prompt, copy.studioCopyPrompt);
  const snippet = useList.children[0].children[0].children[1];
  await exerciseCopyOverlap(fixture, snippet, copy.copy);
};

const exerciseClipboardActions = async (fixture) => {
  const { inspector, copy, button, prompt, useList, requests, navigator, flashTimers, writes } =
    fixture;
  const asset = entry('fox');
  const ready = inspector.render(asset);
  requests[0].resolve(new Response('exact source\n'));
  await ready;
  const snippets = useList.children.map((card) => card.children[0].children[1]);
  assert.ok(snippets.length >= 2);
  const actions = [
    [button, copy.copy],
    [prompt, copy.studioCopyPrompt],
    ...snippets.map((btn) => [btn, copy.copy]),
  ];
  const clipboard = navigator.clipboard;
  for (const [btn, label] of actions) {
    navigator.clipboard = {
      writeText: async () => {
        throw new Error('Permission denied');
      },
    };
    await btn.click();
    assert.equal(btn.textContent, copy.retry);
    assert.equal(btn.title, copy.copyFailed);
    assert.equal(btn.disabled, false);
    delete navigator.clipboard;
    await btn.click();
    assert.equal(btn.textContent, copy.retry);
    assert.equal(btn.title, copy.copyFailed);
    assert.equal(btn.disabled, false);

    navigator.clipboard = clipboard;
    await btn.click();
    assert.equal(btn.textContent, copy.copied);
    assert.equal(btn.title, '');
    flashTimers.at(-1)();
    assert.equal(btn.textContent, label);
  }
  assert.equal(writes[1], writes[2], 'inspector and Use card copy the same prompt');
  const urls = [agentGuideUrl, 'https://preview.test:8443/source/fox.ashfox'];
  assert.deepEqual(writes[1].match(/https?:\/\/\S+/g), urls);
  await button.click();
  const priorFlash = flashTimers.at(-1);
  delete navigator.clipboard;
  await button.click();
  priorFlash();
  assert.equal(button.textContent, copy.retry, 'an old success timer cannot hide failure');
  navigator.clipboard = clipboard;
  await button.click();
  assert.equal(button.textContent, copy.copied, 'retry recovers without a reload');
};

const clipboardFixture = () => {
  const appended = new Set();
  const writes = [];
  const calls = [];
  const document = {
    body: { append: (node) => appended.add(node) },
    createElement: (tag) => {
      assert.equal(tag, 'textarea');
      const node = {
        style: {},
        setAttribute() {},
        select: () => {
          assert.ok(appended.has(node));
          writes.push(node.value);
        },
        remove: () => appended.delete(node),
      };
      return node;
    },
  };
  const navigator = {};
  const window = {};
  initShell({ document, navigator, window });
  return { appended, writes, calls, document, navigator, copyText: window.ashfoxCopyText };
};

const exerciseClipboardTransport = async () => {
  const { appended, writes, calls, document, navigator, copyText } = clipboardFixture();
  navigator.clipboard = { writeText: async (text) => writes.push(text) };
  document.execCommand = (command) => {
    calls.push(command);
    return true;
  };
  assert.equal(await copyText('  exact\r\n한글  '), true);
  assert.deepEqual(writes, ['  exact\r\n한글  ']);
  assert.deepEqual(calls, []);
  navigator.clipboard.writeText = async () => {
    throw new Error('Permission denied');
  };
  assert.equal(await copyText('denied'), false);
  assert.deepEqual(calls, [], 'denial does not attempt a different clipboard path');

  delete navigator.clipboard;
  assert.equal(await copyText(''), true);
  navigator.clipboard = {};
  assert.equal(await copyText(' fallback\n한글 '), true);
  assert.deepEqual(writes, ['  exact\r\n한글  ', '', ' fallback\n한글 ']);
  assert.deepEqual(calls, ['copy', 'copy']);
  assert.equal(appended.size, 0);
  document.execCommand = () => false;
  assert.equal(await copyText('unavailable'), false);
  assert.equal(appended.size, 0);
  document.execCommand = () => {
    assert.equal(appended.size, 1);
    throw new Error('Clipboard blocked');
  };
  assert.equal(await copyText('throw'), false);
  assert.equal(appended.size, 0, 'throwing fallback must dispose its temporary textarea');
  delete document.execCommand;
  assert.equal(await copyText('missing APIs'), false);
  assert.equal(appended.size, 0);
};

await exerciseClipboardTransport();

for (const locale of localeRegistry.locales) {
  const world = {
    ...entry('bay'),
    domain: 'world',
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
  await withInspector(locale, async ({ inspector, download, requests }) => {
    for (const asset of [world, entry('fox')]) {
      const pending = inspector.render(asset);
      assert.equal(download.href, asset.downloadHref);
      requests.at(-1).resolve(new Response(asset === world ? 'ashfox 1 world bay {}' : ''));
      await pending;
    }
  });
  await withInspector(locale, exerciseCamera);
  await withInspector(locale, exerciseFailure);
  await withInspector(locale, exerciseStale);
  await withInspector(locale, exerciseDeferredClipboard, { deferClipboard: true });
  await withInspector(locale, exerciseClipboardActions);
  await withInspector(locale, (fixture) => exerciseByteSizes(fixture, locale));
}
console.log('inspector source and byte size tests passed');
