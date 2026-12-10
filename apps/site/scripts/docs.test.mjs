import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as afterEvents } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { loadDocumentation } from '../src/docs.mjs';
import { localeRegistry } from '../src/locales.mjs';

const fixture = await mkdtemp(path.join(tmpdir(), 'ashfox-docs-'));
try {
  await mkdir(path.join(fixture, 'architecture'));
  await writeFile(
    path.join(fixture, 'public.json'),
    JSON.stringify([
      {
        id: 'learn',
        label: 'Learn',
        pages: [
          { source: 'README.md', route: '/docs/' },
          { source: 'architecture/syntax.md', route: '/docs/language/syntax/' },
        ],
      },
    ]),
  );
  const literal = '[public](architecture/syntax.md) [private](architecture/internal.md)';
  const fence = `\`\`\`md\n${literal}\n\`\`\``;
  const readme = [
    '# Start',
    '[inline](architecture/syntax.md#Unit%20Types)',
    '[reference][syntax]',
    '![preview][syntax]',
    '[syntax]: architecture/syntax.md#Unit%20Types "Details"',
    `\`${literal}\``,
    fence,
  ].join('\n\n');
  await writeFile(path.join(fixture, 'README.md'), readme);
  await writeFile(
    path.join(fixture, 'architecture/syntax.md'),
    '# Syntax\n\n## Units\n\n[Example](../../showcase/assets/models/griffin_boss.ashfox)\n\n[External](https://example.com/readme.md)',
  );
  await writeFile(path.join(fixture, 'architecture/internal.md'), '# Private codebase');
  const ko = localeRegistry.locales.find((locale) => locale.code === 'ko');
  const translated = path.join(fixture, 'translations', 'ko');
  await mkdir(path.join(translated, 'architecture'), { recursive: true });
  const revisions = {};
  for (const source of ['README.md', 'architecture/syntax.md']) {
    const original = await readFile(path.join(fixture, source), 'utf8');
    revisions[source] = createHash('sha256').update(original).digest('hex');
    await writeFile(path.join(translated, source), original.replace(fence, '{{source-code:0}}'));
  }
  await writeFile(path.join(translated, 'revisions.json'), JSON.stringify(revisions));
  const pages = await loadDocumentation(fixture);
  assert.deepEqual(
    pages.map((page) => page.route),
    ['/docs/', '/docs/language/syntax/'],
  );
  for (const [page, prefix] of [
    [pages[0], ''],
    [(await loadDocumentation(fixture, ko))[0], '/ko'],
  ]) {
    const route = `${prefix}/docs/language/syntax/#unit-types`;
    assert.ok(page.html.includes(`href="${route}">inline</a>`));
    assert.ok(page.html.includes(`href="${route}" title="Details">reference</a>`));
    assert.ok(page.html.includes(`src="${route}"`));
    assert.ok(page.html.includes(`<code>${literal}</code>`));
    assert.ok(page.html.includes(`<code class="language-md">${literal}\n</code>`));
  }
  assert.match(pages[1].html, /href="\/showcase\/assets\/models\/griffin_boss\.ashfox"/);
  assert.match(pages[1].html, /href="https:\/\/example.com\/readme.md"/);
  for (const link of [
    '[Internal](architecture/internal.md)',
    '[Internal][private]\n\n[private]: architecture/internal.md',
  ]) {
    await writeFile(path.join(translated, 'README.md'), link);
    await assert.rejects(
      loadDocumentation(fixture, ko),
      /links to unpublished architecture\/internal.md/,
    );
    await writeFile(path.join(fixture, 'README.md'), link);
    await assert.rejects(
      loadDocumentation(fixture),
      /links to unpublished architecture\/internal.md/,
    );
    await writeFile(path.join(fixture, 'README.md'), readme);
  }
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const documents = await loadDocumentation(path.resolve(siteRoot, '../../docs'));
const sitemap = await readFile(path.join(siteRoot, 'dist/sitemap.xml'), 'utf8');
await Promise.all(
  documents.map(async (document) => {
    const html = await readFile(path.join(siteRoot, 'dist', document.route, 'index.html'), 'utf8');
    for (const page of documents) {
      assert.ok(
        html.includes(`href="${page.route}"`),
        `${document.route} must expose ${page.route}`,
      );
    }
    assert.ok(html.includes('aria-label="Continue reading"'));
    assert.ok(sitemap.includes(document.route));
    assert.doesNotMatch(
      html,
      /npm run build:cli|apps\/cli\/|packages\/engine-core|development-manifest\.json/,
    );
  }),
);
await Promise.all(
  ['codebase', 'asset-codebase', 'review', 'asset-language'].map(async (internal) => {
    const route = `/docs/architecture/${internal}/`;
    assert.ok(!sitemap.includes(route));
    await assert.rejects(readFile(path.join(siteRoot, 'dist', route, 'index.html')), {
      code: 'ENOENT',
    });
  }),
);
console.log('public docs catalog, navigation, links, and publication boundaries verified');

await Promise.all([
  ...['showcase/assets/sprites/iron_sword.ashfox', 'showcase/.ashfoxworkspace'].map(
    async (relative) => {
      assert.deepEqual(
        await readFile(path.join(siteRoot, 'dist', relative)),
        await readFile(path.resolve(siteRoot, '../..', relative)),
      );
    },
  ),
  ...['ashfox-cli.tgz', 'starter.zip', 'showcase.zip'].map(async (name) => {
    assert.deepEqual(
      await readFile(path.join(siteRoot, 'dist/downloads', name)),
      await readFile(path.resolve(siteRoot, '../../dist/docs-delivery', name)),
    );
  }),
]);
const redirects = (await readFile(path.join(siteRoot, 'dist/_redirects'), 'utf8'))
  .trim()
  .split('\n');
const stable = JSON.parse(
  await readFile(path.resolve(siteRoot, '../../scripts/release/stable.json'), 'utf8'),
);
for (const rule of redirects) {
  const fields = rule.trim().split(/\s+/);
  assert.equal(fields.length, 3);
  assert.ok(
    ['301', '302', '303', '307', '308'].includes(fields[2]),
    'Cloudflare requires a numeric redirect status',
  );
}
assert.ok(redirects.includes('/home / 301'));
assert.ok(redirects.includes('/home/ / 301'));
assert.ok(redirects.includes('/docs /docs/ 301'));
assert.ok(
  redirects.includes(
    `/downloads/ashfox-cli.tgz https://github.com/sigee-min/ashfox/releases/download/v${stable.version}/ashfox-cli.tgz 302`,
  ),
);
const landing = await readFile(path.join(siteRoot, 'dist/index.html'), 'utf8');
const docs = await readFile(path.join(siteRoot, 'dist/docs/index.html'), 'utf8');
for (const [kind, html] of [
  ['landing', landing],
  ['docs', docs],
]) {
  const image = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
  assert.ok(image);
  const imagePath = new URL(image).pathname;
  assert.match(imagePath, new RegExp(`^/static/site-social-${kind}-[a-f0-9]{12}\\.png$`));
  assert.ok(html.includes(`<meta name="twitter:image" content="${image}">`));
  assert.doesNotMatch(html, /Build your next world/);
  const bytes = await readFile(path.join(siteRoot, 'dist', imagePath));
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(bytes.readUInt32BE(16), 1200);
  assert.equal(bytes.readUInt32BE(20), 630);
}

const searchClient = await readFile(new URL('../src/docs-client.js', import.meta.url), 'utf8');
class SearchElement extends EventTarget {
  children = [];
  value = '';
  set textContent(value) {
    this.children = [value];
  }
  get textContent() {
    return this.children
      .map((child) => (typeof child === 'string' ? child : child.textContent))
      .join('');
  }
  append(...children) {
    this.children.push(...children);
  }
}

const searchFixture = (lang) => {
  const nodes = Object.fromEntries(
    ['url', 'dialog', 'open', 'input', 'results'].map((key) => [key, new SearchElement()]),
  );
  nodes.url.dataset = { docsSearchUrl: '/index.json' };
  nodes.dialog.showModal = () => {
    nodes.dialog.open = true;
  };
  nodes.open.focus = () => {
    nodes.open.focused = true;
  };
  nodes.input.focus = () => {
    nodes.input.focused = true;
  };
  const document = Object.assign(new EventTarget(), {
    documentElement: { lang },
    querySelector: (selector) => nodes[selector.slice('[data-docs-search-'.length, -1)],
    createElement: () => new SearchElement(),
  });
  const requests = [];
  const fetch = (url) => {
    assert.equal(url, '/index.json');
    const request = Promise.withResolvers();
    requests.push(request);
    return request.promise;
  };
  runInNewContext(searchClient, { document, fetch });
  return { ...nodes, requests, clickOpen: () => nodes.open.dispatchEvent(new Event('click')) };
};

const entry = {
  title: 'Sound',
  route: '/docs/sound/',
  section: 'Guide',
  description: 'Audio',
  headings: [],
};
for (const [lang, error, retry] of [
  ['en', 'Could not load the search index.', 'Try again'],
  ['ko', '검색 색인을 불러올 수 없습니다.', '다시 시도'],
]) {
  for (const failure of [
    (request) => request.reject(new Error('offline')),
    (request) => request.resolve(new Response(null, { status: 503 })),
    (request) => request.resolve(new Response('{')),
    (request) => request.resolve(Response.json({})),
    (request) => request.resolve(Response.json([entry, null])),
    (request) => request.resolve(Response.json([{ ...entry, headings: 'invalid' }])),
  ]) {
    const ui = searchFixture(lang);
    ui.clickOpen();
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.open.focused, true);
    assert.equal(ui.input.focused, true);
    ui.clickOpen();
    assert.equal(ui.requests.length, 1);
    failure(ui.requests[0]);
    await afterEvents();
    assert.equal(ui.results.textContent, error + retry);
    if (lang === 'ko') ui.results.children.at(-1).dispatchEvent(new Event('click'));
    else {
      ui.dialog.open = false;
      ui.clickOpen();
    }
    assert.equal(ui.requests.length, 2);
    ui.input.value = 'audio';
    ui.input.dispatchEvent(new Event('input'));
    ui.requests[1].resolve(Response.json([entry, { ...entry, title: 'Other', description: '' }]));
    await afterEvents();
    assert.equal(ui.results.textContent, 'SoundGuide · Audio');
    assert.equal(ui.results.children.at(-1).href, entry.route);
    ui.clickOpen();
    assert.equal(ui.requests.length, 2);
  }
}

const emptySearch = searchFixture('en');
emptySearch.clickOpen();
emptySearch.requests[0].resolve(Response.json([]));
await afterEvents();
assert.equal(emptySearch.results.textContent, 'No results found.');
emptySearch.clickOpen();
assert.equal(emptySearch.requests.length, 1);
