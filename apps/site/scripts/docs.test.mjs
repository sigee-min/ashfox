import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as afterEvents } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { escapeHtml } from '@ashfox/internal-contracts';
import release from '../../../scripts/release/repository.js';
import { loadDocumentation } from '../src/documentation.mjs';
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
    '# Syntax\n\n## Units\n\n[Example](../showcase/assets/models/tideline_heron.ashfox)\n\n[External](https://example.com/readme.md)',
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
  assert.match(pages[1].html, /href="\/showcase\/assets\/models\/tideline_heron\.ashfox"/);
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
  // The source paragraph threshold is evaluated before link labels and emphasis are rendered.
  const summary = [
    '# Heading',
    '<!-- This maintenance comment is not part of the visible article. -->',
    '123456789012345678901234567890',
    '- A list item that is long enough to exceed the paragraph threshold',
    '| A long table column that should not supply the description |',
    '```md\nThis code block is long enough to exceed the paragraph threshold.\n```',
    'Read **[_the guide_][guide]** for `a_b*c`, raw_name, \\*star\\*,  \n' +
      'and ``` a `` b ```, ![a diagram][guide], ![*plain*](data:), &amp; and `<x>&amp;`.',
    '[guide]: architecture/syntax.md',
  ];
  const source = summary.join('\n\n');
  await writeFile(path.join(fixture, 'README.md'), source);
  await writeFile(path.join(translated, 'README.md'), source.replace('Read **', '참고 **'));
  await writeFile(
    path.join(translated, 'revisions.json'),
    JSON.stringify({
      ...revisions,
      'README.md': createHash('sha256').update(source).digest('hex'),
    }),
  );
  for (const [locale, verb] of [
    [undefined, 'Read'],
    [ko, '참고'],
  ]) {
    const [document] = await loadDocumentation(fixture, locale);
    assert.equal(
      document.description,
      verb +
        ' the guide for a_b*c, raw_name, *star*, and a `` b, a diagram, *plain*, & and <x>&amp;.',
    );
  }
  await writeFile(path.join(fixture, 'README.md'), '#\n\n# Later heading');
  const [emptyHeading] = await loadDocumentation(fixture);
  assert.equal(emptyHeading.title, 'README');
  assert.equal(
    emptyHeading.description,
    'ashfox guides for creating, reviewing, saving, and exporting low-poly assets.',
  );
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
for (const [prefix, label] of [
  ['', 'Runtime SDKs'],
  ['/ko', '런타임 SDK'],
]) {
  const route = `${prefix}/docs/guides/sdk/`;
  const title = `${label} (--sdk three|unity|godot)`;
  const page = await readFile(path.join(siteRoot, 'dist', route, 'index.html'), 'utf8');
  assert.ok(page.includes(`<title>${title} | Ashfox</title>`));
  assert.ok(page.includes(`href="${route}">${title}</a>`));
}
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
  ...['docs/showcase/assets/sprites/wayfinder_dial.ashfox', 'docs/showcase/.ashfoxworkspace'].map(
    async (relative) => {
      assert.deepEqual(
        await readFile(path.join(siteRoot, 'dist', path.relative('docs', relative))),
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
    `/downloads/ashfox-cli.tgz ${release.repositoryUrl}/releases/download/v${stable.version}/ashfox-cli.tgz 302`,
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
  // Observe string operations in the isolated client realm rather than timing searches.
  const calls = { normalize: [], match: [] };
  runInNewContext(
    `
    const lower = String.prototype.toLowerCase;
    const includes = String.prototype.includes;
    String.prototype.toLowerCase = function () {
      calls.normalize.push(String(this));
      return lower.call(this);
    };
    String.prototype.includes = function (...args) {
      calls.match.push(String(this));
      return includes.apply(this, args);
    };
    ${searchClient}
    `,
    { document, fetch, calls },
  );
  return {
    ...nodes,
    requests,
    calls,
    clickOpen: () => nodes.open.dispatchEvent(new Event('click')),
  };
};

for (const [lang, prefix] of [
  ['en', ''],
  ['ko', '/ko'],
]) {
  const route = `${prefix}/docs/guides/vfx/`;
  const html = await readFile(path.join(siteRoot, 'dist', route, 'index.html'), 'utf8');
  const indexPath = html.match(/data-docs-search-url="([^"]+)"/)[1];
  const index = JSON.parse(await readFile(path.join(siteRoot, 'dist', indexPath), 'utf8'));
  const description = index.find((doc) => doc.route === route).description;
  assert.ok(description.includes('KHR_materials_unlit'));
  const article = JSON.parse(html.match(/<script type="application\/ld\+json">(.+?)<\/script>/)[1]);
  assert.equal(article.description, description);
  for (const field of [
    'name="description"',
    'property="og:description"',
    'name="twitter:description"',
  ]) {
    assert.ok(html.includes(`<meta ${field} content="${escapeHtml(description)}">`));
  }
  const ui = searchFixture(lang);
  ui.clickOpen();
  ui.input.value = 'KHR_materials_unlit';
  ui.requests[0].resolve(Response.json(index));
  await afterEvents();
  const result = ui.results.children.find((child) => child.href === route);
  assert.ok(result?.textContent.includes('KHR_materials_unlit'), route);
}

const entry = {
  title: 'Sound',
  route: '/docs/sound/',
  section: 'Guide',
  description: 'Audio',
  headings: [],
  commands: [],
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
    (request) => request.resolve(Response.json([{ ...entry, commands: [null] }])),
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
    assert.deepEqual(ui.calls.normalize, []);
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

// Include misses before and between matches, as well as documents beyond the result cap.
const catalog = Array.from({ length: 30 }, (_, i) => ({
  title: `Doc ${i}`,
  route: `/docs/onlyroute/${i}/`,
  section: i % 3 === 0 ? 'Other' : 'GUIDE',
  description: i === 29 ? 'Unique Audio' : 'Overview',
  commands: i === 29 ? ['ashfox doctor'] : i === 0 ? ['ashfox guide'] : [],
  headings: i < 12 ? ['Limit'] : i === 29 ? ['Wave', 'FoRm'] : [],
}));
const haystacks = catalog.map(
  (doc) => `${doc.title} ${doc.section} ${doc.description} ${doc.headings.join(' ')}`,
);
const ui = searchFixture('en');
ui.clickOpen();
ui.requests[0].resolve(Response.json(catalog));
await afterEvents();
const normalization = haystacks.flatMap((hay, i) => [hay, catalog[i].commands.join('\n')]);
assert.deepEqual(ui.calls.normalize, [...normalization, '']);
assert.deepEqual(ui.calls.match, []);

const resultRoutes = () =>
  ui.results.children.filter((child) => child.href).map((child) => child.href);
const routesAt = (indices) => indices.map((i) => catalog[i].route);
const firstTwelve = Array.from({ length: 12 }, (_, i) => i);
assert.deepEqual(resultRoutes(), routesAt(firstTwelve));

for (const [query, indices, scanCount] of [
  ['', firstTwelve, 0],
  ['  \t ', firstTwelve, 0],
  [' gUiDE ', [1, 2, 4, 5, 7, 8, 10, 11, 13, 14, 16, 17], 18],
  ['limit', firstTwelve, 12],
  ['DoC 2', [2, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29], 30],
  ['UNIQUE audio', [29], 30],
  ['wave FORM', [29], 30],
  ['Audio Wave', [29], 30],
  ['ASHFOX doctor', [29], 30],
  ['onlyroute', [], 30],
]) {
  ui.calls.normalize.length = 0;
  ui.calls.match.length = 0;
  ui.input.value = query;
  ui.input.dispatchEvent(new Event('input'));
  assert.deepEqual(resultRoutes(), routesAt(indices), query);
  if (indices.length === 0) assert.equal(ui.results.textContent, 'No results found.');
  assert.deepEqual(ui.calls.normalize, [query.trim()], query);
  assert.deepEqual(
    ui.calls.match.filter((text) => text.startsWith('doc ')),
    haystacks.slice(0, scanCount).map((hay) => hay.toLowerCase()),
    query,
  );
  assert.equal(ui.requests.length, 1);
}
