import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import release from '../../../scripts/release/repository.js';
import { loadDocumentation } from '../src/documentation.mjs';
import { localeRegistry } from '../src/locales.mjs';

// 1. Documentation link rewriting, unpublished rejection, and summary extraction.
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
  const readme =
    '# Start\n\n[inline](architecture/syntax.md#Unit%20Types)\n\n`[private](architecture/internal.md)`';
  await writeFile(path.join(fixture, 'README.md'), readme);
  await writeFile(
    path.join(fixture, 'architecture/syntax.md'),
    '# Syntax\n\n[Example](../showcase/assets/models/tideline_heron.ashfox)',
  );
  await writeFile(path.join(fixture, 'architecture/internal.md'), '# Private');
  const ko = localeRegistry.locales.find((l) => l.code === 'ko');
  const translated = path.join(fixture, 'translations/ko');
  await mkdir(path.join(translated, 'architecture'), { recursive: true });
  const revs = {};
  for (const s of ['README.md', 'architecture/syntax.md']) {
    const orig = await readFile(path.join(fixture, s), 'utf8');
    revs[s] = createHash('sha256').update(orig).digest('hex');
    await writeFile(path.join(translated, s), orig);
  }
  await writeFile(path.join(translated, 'revisions.json'), JSON.stringify(revs));
  const pages = await loadDocumentation(fixture);
  assert.ok(pages[0].html.includes('href="/docs/language/syntax/#unit-types">inline</a>'));
  assert.ok(
    (await loadDocumentation(fixture, ko))[0].html.includes(
      'href="/ko/docs/language/syntax/#unit-types">inline</a>',
    ),
  );
  assert.match(pages[1].html, /href="\/showcase\/assets\/models\/tideline_heron\.ashfox"/);

  await writeFile(path.join(fixture, 'README.md'), '[Internal](architecture/internal.md)');
  await assert.rejects(
    loadDocumentation(fixture),
    /links to unpublished architecture\/internal\.md/,
  );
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
console.log('public docs catalog, navigation, links, redirects & social PNGs verified');
