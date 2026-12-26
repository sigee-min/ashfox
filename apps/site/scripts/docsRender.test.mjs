import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ASSET_CATALOG } from '../../../scripts/landing/catalog.js';
import { loadAllDocumentation } from '../src/docs.mjs';
import { renderDocumentationPage } from '../src/templates/docs.mjs';
import { renderLandingPage } from '../src/templates/landing.mjs';
import { WORKBENCH } from '../src/templates/landingData.mjs';
import { checkHtmlPages } from './check/htmlPages.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');

const fixture = await mkdtemp(path.join(tmpdir(), 'ashfox-docs-render-'));
try {
  const koRoot = path.join(fixture, 'translations', 'ko');
  await mkdir(koRoot, { recursive: true });
  const writePair = async (enFiles, koFiles, pages) => {
    const revs = Object.fromEntries(Object.entries(enFiles).map(([k, v]) => [k, sha(v)]));
    await writeFile(
      path.join(fixture, 'public.json'),
      JSON.stringify([{ id: 'learn', label: 'Learn', pages }]),
    );
    await writeFile(path.join(koRoot, 'revisions.json'), JSON.stringify(revs));
    for (const [root, files] of [
      [fixture, enFiles],
      [koRoot, koFiles],
    ]) {
      for (const [rel, body] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
        await writeFile(path.join(root, rel), body);
      }
    }
  };

  // 1. HTML sanitization, script/onerror escaping, javascript:/data: stripping & comment removal.
  const md = [
    '# Introduction',
    '## Example',
    '## Example',
    '<script>/* sample */</script>',
    'Example <img src="/media/sample.png" onerror=""> in prose.',
    '[Plain label](javascript:) and ![Plain image label](data:).',
    '<!-- maintenance marker -->',
  ].join('\n\n');
  await writePair(
    { 'README.md': md },
    { 'README.md': md.replace('# Introduction', '# 소개').replaceAll('## Example', '## 예제') },
    [{ source: 'README.md', route: '/docs/' }],
  );
  for (const doc of await loadAllDocumentation(fixture)) {
    assert.deepEqual(
      doc.toc.map((i) => i.id),
      ['example', 'example-2'],
    );
    assert.ok(doc.html.includes('&lt;script&gt;/* sample */&lt;/script&gt;'));
    assert.ok(doc.html.includes('<p>Plain label and Plain image label.</p>'));
    assert.doesNotMatch(doc.html, /<script|<img[^>]*onerror|maintenance marker/i);
  }

  // 2. checkHtmlPages rejects duplicate IDs; invalid studioDomain fails closed.
  const dupFile = path.join(fixture, 'dup.html');
  await writeFile(
    dupFile,
    '<!doctype html><html><head><meta name="description" content="D"><meta name="robots" content="index,follow"><meta property="og:title" content="D"><meta property="og:description" content="D"><meta property="og:url" content="https://ashfox.dev/docs/"><meta property="og:image" content="https://ashfox.dev/static/og.png"><meta name="twitter:card" content="summary_large_image"><link rel="canonical" href="https://ashfox.dev/docs/"></head><body><h1 id="g">G</h1><h2 id="dup">A</h2><p id="dup">B</p></body></html>',
  );
  const dupFails = [];
  await checkHtmlPages([dupFile], fixture, dupFails);
  assert.deepEqual(dupFails, [`${dupFile}: duplicate id "dup"`]);

  await writeFile(
    path.join(fixture, 'public.json'),
    JSON.stringify([
      {
        id: 'learn',
        label: 'Learn',
        pages: [{ source: 'README.md', route: '/docs/', studioDomain: 'invalid' }],
      },
    ]),
  );
  await assert.rejects(loadAllDocumentation(fixture), /Invalid studioDomain for README\.md/);
} finally {
  await rm(fixture, { recursive: true, force: true });
}

// 3. Published docs studioDomain callouts across both locales.
const published = await loadAllDocumentation(
  fileURLToPath(new URL('../../../docs/', import.meta.url)),
);
for (const doc of published) {
  const html = renderDocumentationPage({
    assets: { social: { docs: '/og.png' }, css: '/s.css', js: '/s.js' },
    config: { siteOrigin: 'https://ashfox.io' },
    document: doc,
    documents: [doc],
  });
  const callouts = [...html.matchAll(/<a class="section-link" href="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(
    callouts,
    doc.studioDomain ? [`${doc.locale.prefix}/assets/?domain=${doc.studioDomain}`] : [],
  );
}

// Render every workbench excerpt against the published sources without compiling the media.
const landing = renderLandingPage({
  assets: { social: { landing: '/og.png' }, css: '/s.css', js: '/s.js' },
  config: { siteOrigin: 'https://ashfox.io' },
  catalog: ASSET_CATALOG.map((entry) => ({ ...entry, outputHref: '/media', meta: {}, peaks: [] })),
});
for (const { kind } of WORKBENCH) assert.ok(landing.includes(`id="scene-${kind}"`), kind);
