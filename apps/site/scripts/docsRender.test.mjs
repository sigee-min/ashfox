import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadAllDocumentation } from '../src/docs.mjs';
import { loadDocumentation } from '../src/documentation.mjs';
import headingEntities from '../src/htmlEntities.json' with { type: 'json' };
import { renderDocumentationPage } from '../src/templates/docs.mjs';
import { buildDocsSearch } from './build/assets.mjs';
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
    for (const [rel, body] of Object.entries(enFiles)) {
      await mkdir(path.dirname(path.join(fixture, rel)), { recursive: true });
      await writeFile(path.join(fixture, rel), body);
    }
    for (const [rel, body] of Object.entries(koFiles)) {
      await mkdir(path.dirname(path.join(koRoot, rel)), { recursive: true });
      await writeFile(path.join(koRoot, rel), body);
    }
  };

  // 1. HTML sanitization, script/onerror escaping, javascript:/data: stripping & comment removal.
  const md = [
    '# Introduction',
    '## Example',
    '[Jump](#example) and [Visit](https://example.com/?a=1&b=2).',
    '![Diagram](/media/diagram.png)',
    '```html\n<strong>code</strong>\n```',
    '<script>/* sample */</script>',
    'Example <img src="/media/sample.png" onerror=""> in prose.',
    '[Plain label](javascript:) and ![Plain image label](data:).',
    '<!-- maintenance marker -->',
  ].join('\n\n');
  await writePair(
    { 'README.md': md },
    {
      'README.md': md.replace('# Introduction', '# 소개').replace('## Example', '## 예제'),
    },
    [{ source: 'README.md', route: '/docs/' }],
  );
  const [enDoc, koDoc] = await loadAllDocumentation(fixture);
  assert.equal(enDoc.contentLanguage, 'en');
  assert.equal(koDoc.contentLanguage, 'ko');
  for (const [doc, heading] of [
    [enDoc, 'Example'],
    [koDoc, '예제'],
  ]) {
    assert.deepEqual(doc.toc, [{ id: 'example', level: 2, text: heading }]);
    assert.ok(doc.html.includes('&lt;script&gt;/* sample */&lt;/script&gt;'));
    assert.ok(doc.html.includes('<p>Plain label and Plain image label.</p>'));
    assert.doesNotMatch(doc.html, /<script|<img[^>]*onerror|maintenance marker/i);
  }

  // 2. Duplicate heading ID disambiguation + HTML entity decoding + search index + checkHtmlPages duplicate id.
  const collisionEn =
    '# Guide\n\n## Example\n\n## Example\n\n## Example 2\n\n## Overview 2\n\n## Overview\n\n## Overview\n\n## Section\n\n## Section';
  const collisionKo =
    '# 안내\n\n## 예제\n\n## 예제\n\n## 예제 2\n\n## 개요 2\n\n## 개요\n\n## 개요\n\n## 절\n\n## 절';
  await writePair({ 'README.md': collisionEn }, { 'README.md': collisionKo }, [
    { source: 'README.md', route: '/docs/' },
  ]);
  const [enCol, koCol] = await loadAllDocumentation(fixture);
  const expectedIds = [
    'example',
    'example-2',
    'example-2-2',
    'overview-2',
    'overview',
    'overview-3',
    'section',
    'section-2',
  ];
  assert.deepEqual(
    enCol.toc.map((i) => i.id),
    expectedIds,
  );
  assert.deepEqual(
    koCol.toc.map((i) => i.id),
    expectedIds,
  );

  assert.equal(Object.keys(headingEntities).length, 2231);
  const entityEn = [
    '*Guide* &amp; `` reference `<id>` ``\n============================',
    '## Authoring conventions & hygiene',
    '### *"Quotes"* and **\'apostrophes\'** with `element <id>`',
    '## Named &amp; decimal &#38; hex &#x26; &NotEqualTilde; &#65; &#xAC00; &#x1F600; &#0;',
    '## Literal `&amp;` and `&#39;`',
  ].join('\n\n');
  const entityKo = entityEn
    .replace('*Guide*', '*안내*')
    .replace('Authoring conventions & hygiene', '작성 규칙 & 위생');
  await writePair({ 'README.md': entityEn }, { 'README.md': entityKo }, [
    { source: 'README.md', route: '/docs/' },
  ]);
  const entityDocs = await loadAllDocumentation(fixture);
  assert.equal(entityDocs[0].title, 'Guide & reference `<id>`');
  assert.equal(entityDocs[0].toc[2].text, 'Named & decimal & hex & ≂̸ A 가 😀 \uFFFD');
  assert.equal(entityDocs[0].toc[3].text, 'Literal &amp; and &#39;');

  const assets = {
    social: { docs: '/og.png' },
    docsSearch: {},
    css: '/s.css',
    js: '/s.js',
  };
  await mkdir(path.join(fixture, 'static'), { recursive: true });
  await buildDocsSearch({
    documents: entityDocs,
    locales: entityDocs.map((d) => d.locale),
    outputRoot: fixture,
    assets,
  });
  const search = JSON.parse(
    await readFile(path.join(fixture, assets.docsSearch.en.slice(1)), 'utf8'),
  );
  assert.deepEqual(
    search[0].headings,
    entityDocs[0].toc.map((i) => i.text),
  );

  const shell = (body) =>
    `<!doctype html><html><head><meta name="description" content="D"><meta name="robots" content="index,follow"><meta property="og:title" content="D"><meta property="og:description" content="D"><meta property="og:url" content="https://ashfox.dev/docs/"><meta property="og:image" content="https://ashfox.dev/static/og.png"><meta name="twitter:card" content="summary_large_image"><link rel="canonical" href="https://ashfox.dev/docs/"></head><body>${body}</body></html>`;
  const dupFile = path.join(fixture, 'dup.html');
  await writeFile(dupFile, shell('<h1 id="g">G</h1><h2 id="dup">A</h2><p id="dup">B</p>'));
  const dupFails = [];
  await checkHtmlPages([dupFile], fixture, dupFails);
  assert.deepEqual(dupFails, [`${dupFile}: duplicate id "dup"`]);

  // 3. Query & fragment link rewriting + unpublished link rejection + studioDomain validation.
  const readme =
    '# Start\n\n[frag](sub/target.md#Unit%20Types) [qfrag](sub/target.md?mode=one#Unit%20Types) [enc](sub/target.md?hash=%23&q=%3F#Unit%20Types)';
  const target =
    '# Target\n\n## Unit Types\n\n[back](../README.md?tab=cli#Start) [show](../showcase/assets/models/tideline_heron.ashfox?v=1#top)';
  await writePair(
    { 'README.md': readme, 'sub/target.md': target },
    { 'README.md': readme, 'sub/target.md': target },
    [
      { source: 'README.md', route: '/docs/', studioDomain: 'world' },
      { source: 'sub/target.md', route: '/docs/target/' },
    ],
  );
  await writeFile(path.join(fixture, 'sub/private.md'), '# Private');
  const qDocs = await loadAllDocumentation(fixture);
  for (const doc of qDocs) {
    if (doc.relativePath === 'README.md') {
      assert.ok(
        doc.html.includes(`href="${doc.locale.prefix}/docs/target/?mode=one#unit-types">qfrag</a>`),
      );
      assert.ok(
        doc.html.includes(
          `href="${doc.locale.prefix}/docs/target/?hash=%23&q=%3F#unit-types">enc</a>`,
        ),
      );
      assert.equal(doc.studioDomain, 'world');
    } else {
      assert.ok(
        doc.html.includes('href="/showcase/assets/models/tideline_heron.ashfox?v=1#top">show</a>'),
      );
    }
  }
  await writeFile(path.join(fixture, 'README.md'), '[p](sub/private.md?mode=one#sec)');
  await assert.rejects(loadDocumentation(fixture), /links to unpublished sub\/private\.md/);
  await writeFile(path.join(fixture, 'README.md'), readme);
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

// 4. Published docs studioDomain callouts across both locales.
const expectedDomains = new Map([
  ['/docs/guides/models/', 'model'],
  ['/docs/guides/sprites/', 'sprite'],
  ['/docs/guides/sounds/', 'sound'],
  ['/docs/guides/vfx/', 'vfx'],
  ['/docs/guides/animation/', 'model'],
  ['/docs/guides/precision-modeling/', 'model'],
  ['/docs/language/textures/', 'sprite'],
  ['/docs/language/sprites/', 'sprite'],
  ['/docs/language/sounds/', 'sound'],
  ['/docs/language/vfx/', 'vfx'],
  ['/docs/language/structures/', 'structure'],
  ['/docs/language/worlds/', 'world'],
]);
const published = await loadAllDocumentation(
  fileURLToPath(new URL('../../../docs/', import.meta.url)),
);
for (const doc of published) {
  const domain = expectedDomains.get(doc.originalRoute);
  assert.equal(doc.studioDomain, domain, doc.route);
  const html = renderDocumentationPage({
    assets: { social: { docs: '/og.png' }, css: '/s.css', js: '/s.js' },
    config: { siteOrigin: 'https://ashfox.io' },
    document: doc,
    documents: [doc],
  });
  const callouts = [...html.matchAll(/<a class="section-link" href="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(callouts, domain ? [`${doc.locale.prefix}/assets/?domain=${domain}`] : []);
}
