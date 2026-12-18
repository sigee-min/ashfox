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

// 1. Documentation link rewriting, unpublished rejection, and summary description extraction.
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
  const readme = `# Start\n\n[inline](architecture/syntax.md#Unit%20Types)\n\n[reference][syntax]\n\n[syntax]: architecture/syntax.md#Unit%20Types "Details"\n\n\`${literal}\`\n\n${fence}`;
  await writeFile(path.join(fixture, 'README.md'), readme);
  await writeFile(
    path.join(fixture, 'architecture/syntax.md'),
    '# Syntax\n\n[Example](../showcase/assets/models/tideline_heron.ashfox)\n\n[Ext](https://example.com/readme.md)',
  );
  await writeFile(path.join(fixture, 'architecture/internal.md'), '# Private');
  const ko = localeRegistry.locales.find((l) => l.code === 'ko');
  const translated = path.join(fixture, 'translations/ko');
  await mkdir(path.join(translated, 'architecture'), { recursive: true });
  const revs = {};
  for (const s of ['README.md', 'architecture/syntax.md']) {
    const orig = await readFile(path.join(fixture, s), 'utf8');
    revs[s] = createHash('sha256').update(orig).digest('hex');
    await writeFile(path.join(translated, s), orig.replace(fence, '{{source-code:0}}'));
  }
  await writeFile(path.join(translated, 'revisions.json'), JSON.stringify(revs));
  const pages = await loadDocumentation(fixture);
  for (const [page, prefix] of [
    [pages[0], ''],
    [(await loadDocumentation(fixture, ko))[0], '/ko'],
  ]) {
    const route = `${prefix}/docs/language/syntax/#unit-types`;
    assert.ok(page.html.includes(`href="${route}">inline</a>`));
    assert.ok(page.html.includes(`<code>${literal}</code>`));
  }
  assert.match(pages[1].html, /href="\/showcase\/assets\/models\/tideline_heron\.ashfox"/);

  await writeFile(path.join(fixture, 'README.md'), '[Internal](architecture/internal.md)');
  await assert.rejects(
    loadDocumentation(fixture),
    /links to unpublished architecture\/internal\.md/,
  );

  const summarySrc =
    '# Heading\n\n<!-- comment -->\n\n- List item\n\nRead **[_the guide_][guide]** for `a_b*c`, \\*star\\*.\n\n[guide]: architecture/syntax.md';
  await writeFile(path.join(fixture, 'README.md'), summarySrc);
  assert.equal(
    (await loadDocumentation(fixture))[0].description,
    'Read the guide for a_b*c, *star*.',
  );
  await writeFile(path.join(fixture, 'README.md'), '#\n\n# Later');
  assert.equal((await loadDocumentation(fixture))[0].title, 'README');
} finally {
  await rm(fixture, { recursive: true, force: true });
}

// 2. Built site docs, sitemap, downloads, Cloudflare _redirects, and social OG PNGs.
const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const documents = await loadDocumentation(path.resolve(siteRoot, '../../docs'));
const sitemap = await readFile(path.join(siteRoot, 'dist/sitemap.xml'), 'utf8');
for (const doc of documents) {
  const html = await readFile(path.join(siteRoot, 'dist', doc.route, 'index.html'), 'utf8');
  assert.ok(html.includes('aria-label="Continue reading"') && sitemap.includes(doc.route));
  assert.doesNotMatch(html, /npm run build:cli|packages\/engine-core|development-manifest\.json/);
}
for (const internal of ['codebase', 'asset-codebase', 'review', 'asset-language']) {
  assert.ok(!sitemap.includes(`/docs/architecture/${internal}/`));
  await assert.rejects(
    readFile(path.join(siteRoot, 'dist/docs/architecture', internal, 'index.html')),
    { code: 'ENOENT' },
  );
}
for (const name of ['ashfox-cli.tgz', 'starter.zip', 'showcase.zip']) {
  assert.deepEqual(
    await readFile(path.join(siteRoot, 'dist/downloads', name)),
    await readFile(path.resolve(siteRoot, '../../dist/docs-delivery', name)),
  );
}
const redirects = (await readFile(path.join(siteRoot, 'dist/_redirects'), 'utf8'))
  .trim()
  .split('\n');
const stable = JSON.parse(
  await readFile(path.resolve(siteRoot, '../../scripts/release/stable.json'), 'utf8'),
);
for (const rule of redirects)
  assert.ok(['301', '302', '303', '307', '308'].includes(rule.trim().split(/\s+/)[2]));
assert.ok(
  redirects.includes(
    `/downloads/ashfox-cli.tgz ${release.repositoryUrl}/releases/download/v${stable.version}/ashfox-cli.tgz 302`,
  ),
);
for (const [kind, file] of [
  ['landing', 'index.html'],
  ['docs', 'docs/index.html'],
]) {
  const html = await readFile(path.join(siteRoot, 'dist', file), 'utf8');
  const imagePath = new URL(html.match(/<meta property="og:image" content="([^"]+)"/)[1]).pathname;
  assert.match(imagePath, new RegExp(`^/static/site-social-${kind}-[a-f0-9]{12}\\.png$`));
  const png = await readFile(path.join(siteRoot, 'dist', imagePath));
  assert.ok(png.readUInt32BE(16) === 1200 && png.readUInt32BE(20) === 630);
}

// 3. Docs search client: live index lookup, error recovery/retry, empty results, and query filtering.
const searchClient = await readFile(new URL('../src/docs-client.js', import.meta.url), 'utf8');
class SearchEl extends EventTarget {
  children = [];
  value = '';
  set textContent(v) {
    this.children = [v];
  }
  get textContent() {
    return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  append(...c) {
    this.children.push(...c);
  }
}
const searchFixture = (lang) => {
  const nodes = Object.fromEntries(
    ['url', 'dialog', 'open', 'input', 'results'].map((k) => [k, new SearchEl()]),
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
  const requests = [];
  runInNewContext(searchClient, {
    document: Object.assign(new EventTarget(), {
      documentElement: { lang },
      querySelector: (s) => nodes[s.slice('[data-docs-search-'.length, -1)],
      createElement: () => new SearchEl(),
    }),
    fetch: () => {
      const r = Promise.withResolvers();
      requests.push(r);
      return r.promise;
    },
  });
  return {
    ...nodes,
    requests,
    clickOpen: () => nodes.open.dispatchEvent(new Event('click')),
  };
};

for (const [lang, prefix] of [
  ['en', ''],
  ['ko', '/ko'],
]) {
  const route = `${prefix}/docs/guides/vfx/`;
  const html = await readFile(path.join(siteRoot, 'dist', route, 'index.html'), 'utf8');
  const index = JSON.parse(
    await readFile(
      path.join(siteRoot, 'dist', html.match(/data-docs-search-url="([^"]+)"/)[1]),
      'utf8',
    ),
  );
  const desc = index.find((d) => d.route === route).description;
  assert.ok(html.includes(`<meta name="description" content="${escapeHtml(desc)}">`));
  const ui = searchFixture(lang);
  ui.clickOpen();
  ui.input.value = 'KHR_materials_unlit';
  ui.requests[0].resolve(Response.json(index));
  await afterEvents();
  assert.ok(ui.results.children.some((c) => c.href === route));
}

const sample = {
  title: 'Sound',
  route: '/docs/sound/',
  section: 'Guide',
  description: 'Audio',
  headings: ['Wave'],
  commands: ['ashfox doctor'],
};
for (const fail of [
  (r) => r.reject(new Error('offline')),
  (r) => r.resolve(new Response(null, { status: 503 })),
  (r) => r.resolve(Response.json({})),
]) {
  const ui = searchFixture('en');
  ui.clickOpen();
  fail(ui.requests[0]);
  await afterEvents();
  assert.match(ui.results.textContent, /Could not load the search index/);
  ui.results.children.at(-1).dispatchEvent(new Event('click'));
  ui.input.value = 'ashfox doctor';
  ui.requests[1].resolve(Response.json([sample]));
  await afterEvents();
  assert.equal(ui.results.children.at(-1).href, sample.route);
}
const emptyUi = searchFixture('en');
emptyUi.clickOpen();
emptyUi.requests[0].resolve(Response.json([]));
await afterEvents();
assert.equal(emptyUi.results.textContent, 'No results found.');
console.log('public docs catalog, navigation, links, redirects, social PNGs & search verified');
