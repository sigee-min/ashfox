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

const markdown = [
  '# Introduction',
  '## Example',
  '[Jump](#example) and [Visit](https://example.com/?a=1&b=2).',
  '![Diagram](/media/diagram.png)',
  '```html\n<strong>code</strong>\n```',
  '<script>/* documentation sample */</script>',
  'Example <img src="/media/sample.png" onerror=""> in prose.',
  'Example <code>one & two</code> in prose.',
  '[Plain label](javascript:) and ![Plain image label](data:).',
  '<!-- documentation maintenance marker -->',
].join('\n\n');

const fixture = await mkdtemp(path.join(tmpdir(), 'ashfox-docs-render-'));
try {
  const translationRoot = path.join(fixture, 'translations', 'ko');
  await mkdir(translationRoot, { recursive: true });
  await Promise.all([
    writeFile(
      path.join(fixture, 'public.json'),
      JSON.stringify([
        { id: 'learn', label: 'Learn', pages: [{ source: 'README.md', route: '/docs/' }] },
      ]),
    ),
    writeFile(path.join(fixture, 'README.md'), markdown),
    writeFile(
      path.join(translationRoot, 'README.md'),
      markdown.replace('# Introduction', '# 소개').replace('## Example', '## 예제'),
    ),
    writeFile(
      path.join(translationRoot, 'revisions.json'),
      JSON.stringify({ 'README.md': createHash('sha256').update(markdown).digest('hex') }),
    ),
  ]);

  const [english, korean] = await loadAllDocumentation(fixture);
  assert.equal(english.contentLanguage, 'en');
  assert.equal(korean.contentLanguage, 'ko');
  for (const [document, title, heading] of [
    [english, 'Introduction', 'Example'],
    [korean, '소개', '예제'],
  ]) {
    const { html, toc } = document;
    const expected = [
      `<h1 id="introduction">${title}</h1>`,
      `<h2 id="example">${heading}</h2>`,
      '<p><a href="#example">Jump</a> and <a href="https://example.com/?a=1&b=2">Visit</a>.</p>',
      '<p><img src="/media/diagram.png" alt="Diagram"></p>',
      '<pre><code class="language-html">&lt;strong&gt;code&lt;/strong&gt;\n</code></pre>',
    ].join('\n');
    assert.ok(html.startsWith(expected + '\n'));
    assert.deepEqual(toc, [{ id: 'example', level: 2, text: heading }]);
    assert.ok(html.includes('&lt;script&gt;/* documentation sample */&lt;/script&gt;'));
    assert.ok(html.includes('&lt;img src=&quot;/media/sample.png&quot; onerror=&quot;&quot;&gt;'));
    assert.ok(html.includes('&lt;code&gt;one &amp; two&lt;/code&gt;'));
    assert.ok(html.includes('<p>Plain label and Plain image label.</p>'));
    assert.doesNotMatch(html, /<script|<img[^>]*onerror|documentation maintenance marker/i);
  }

  const collisionEnglish = [
    '# Guide',
    '## Example',
    '## Example',
    '## Example 2',
    '## Overview 2',
    '## Overview',
    '## Overview',
    '## Note',
    '### Note 2-2',
    '## Note',
    '## Note 2',
    '## Note 2',
    '## Section',
    '## Section',
    '## Section',
  ].join('\n\n');
  const collisionKorean = [
    '# 안내',
    '## 예제',
    '## 예제',
    '## 예제 2',
    '## 개요 2',
    '## 개요',
    '## 개요',
    '## 참고',
    '### 참고 2-2',
    '## 참고',
    '## 참고 2',
    '## 참고 2',
    '## 절',
    '## 절',
    '## 절',
  ].join('\n\n');
  await Promise.all([
    writeFile(path.join(fixture, 'README.md'), collisionEnglish),
    writeFile(path.join(translationRoot, 'README.md'), collisionKorean),
    writeFile(
      path.join(translationRoot, 'revisions.json'),
      JSON.stringify({ 'README.md': createHash('sha256').update(collisionEnglish).digest('hex') }),
    ),
  ]);
  const [enCollision, koCollision] = await loadAllDocumentation(fixture);
  const expectedIds = [
    'example',
    'example-2',
    'example-2-2',
    'overview-2',
    'overview',
    'overview-3',
    'note',
    'note-2-2',
    'note-2',
    'note-2-3',
    'note-2-4',
    'section',
    'section-2',
    'section-3',
  ];
  assert.deepEqual(
    enCollision.toc.map((item) => item.id),
    expectedIds,
  );
  assert.deepEqual(
    koCollision.toc.map((item) => item.id),
    expectedIds,
  );
  for (const document of [enCollision, koCollision]) {
    const htmlIds = [...document.html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(htmlIds, ['guide', ...expectedIds]);
    assert.equal(new Set(htmlIds).size, htmlIds.length);
  }

  const entityEnglish = [
    '```sh\n# Example comment\n```',
    '*Guide* &amp; `` reference `<id>` ``\n============================',
    '# Later',
    '## Authoring conventions & hygiene',
    '### *"Quotes"* and **\'apostrophes\'** with `element <id>`',
    '## Models&nbsp;and textures',
    '## Named &amp; decimal &#38; hex &#x26; &quot;text&quot; &apos;word&apos;',
    '## More &NotEqualTilde; and &foo; &#39; &#x27; &nbsp',
    '## Numeric &#65; &#xAC00; &#x1F600; &#x110000; &#0; &#xD800; &#128; &#x80;',
    '## Literal `&amp;` and `&#39;` and `&nbsp;`',
    '#### &amp;',
    '#### &',
  ].join('\n\n');
  const linkMarkdown = [
    '## Links',
    '[Jump](README.md#Authoring%20conventions%20%26%20hygiene)',
    '[Code](README.md#%22Quotes%22%20and%20%27apostrophes%27%20with%20element%20%3Cid%3E)',
    '[Models](README.md#Models%20and%20textures)',
  ].join('\n\n');
  const entityKorean = entityEnglish
    .replace('*Guide* &amp; `` reference `<id>` ``', '*안내* &amp; `` 참조 `<id>` ``')
    .replace('Authoring conventions & hygiene', '작성 규칙 & 위생')
    .replace('*"Quotes"* and **\'apostrophes\'** with', '*"인용"* 및 **\'따옴표\'**')
    .replace('Models&nbsp;and textures', '모델&nbsp;및 텍스처');
  assert.equal(Object.keys(headingEntities).length, 2231);
  assert.equal(Object.keys(headingEntities).filter((name) => name.endsWith(';')).length, 2125);
  await Promise.all([
    writeFile(
      path.join(fixture, 'public.json'),
      JSON.stringify([
        {
          id: 'learn',
          label: 'Learn',
          pages: [
            { source: 'README.md', route: '/docs/' },
            { source: 'links.md', route: '/docs/links/' },
          ],
        },
      ]),
    ),
    writeFile(path.join(fixture, 'README.md'), entityEnglish),
    writeFile(path.join(translationRoot, 'README.md'), entityKorean),
    writeFile(path.join(fixture, 'links.md'), linkMarkdown),
    writeFile(path.join(translationRoot, 'links.md'), linkMarkdown.replace('## Links', '## 링크')),
    writeFile(
      path.join(translationRoot, 'revisions.json'),
      JSON.stringify({
        'README.md': createHash('sha256').update(entityEnglish).digest('hex'),
        'links.md': createHash('sha256').update(linkMarkdown).digest('hex'),
      }),
    ),
  ]);
  const allEntityDocuments = await loadAllDocumentation(fixture);
  const entityDocuments = allEntityDocuments.filter(
    (document) => document.relativePath === 'README.md',
  );
  const entityToc = [
    { id: 'authoring-conventions-hygiene', level: 2, text: 'Authoring conventions & hygiene' },
    {
      id: 'quotes-and-apostrophes-with-element-id',
      level: 3,
      text: '"Quotes" and \'apostrophes\' with element <id>',
    },
    { id: 'models-and-textures', level: 2, text: 'Models\u00a0and textures' },
    {
      id: 'named-decimal-hex-text-word',
      level: 2,
      text: 'Named & decimal & hex & "text" \'word\'',
    },
    { id: 'more-and-foo-nbsp', level: 2, text: "More ≂̸ and &foo; ' ' &nbsp" },
    { id: 'numeric-a-가', level: 2, text: 'Numeric A 가 😀 � � � € €' },
    { id: 'literal-amp-and-39-and-nbsp', level: 2, text: 'Literal &amp; and &#39; and &nbsp;' },
    { id: 'section', level: 4, text: '&' },
    { id: 'section-2', level: 4, text: '&' },
  ];
  assert.deepEqual(entityDocuments[0].toc, entityToc);
  assert.deepEqual(entityDocuments[1].toc, [
    { ...entityToc[0], text: '작성 규칙 & 위생' },
    { ...entityToc[1], text: '"인용" 및 \'따옴표\' element <id>' },
    { ...entityToc[2], text: '모델\u00a0및 텍스처' },
    ...entityToc.slice(3),
  ]);

  const assets = {
    social: { docs: '/og-docs.png' },
    docsSearch: {},
    css: '/static/site.css',
    js: '/static/site.js',
  };
  await mkdir(path.join(fixture, 'static'), { recursive: true });
  await buildDocsSearch({
    documents: allEntityDocuments,
    locales: entityDocuments.map((document) => document.locale),
    outputRoot: fixture,
    assets,
  });
  for (const document of entityDocuments) {
    const english = document.contentLanguage === 'en';
    const title = english ? 'Guide & reference `<id>`' : '안내 & 참조 `<id>`';
    assert.equal(document.title, title);
    const expectedAnchors = ['guide-reference-id', 'later', ...entityToc.map((item) => item.id)];
    assert.deepEqual(
      [...document.html.matchAll(/<h[1-4] id="([^"]+)"/g)].map((match) => match[1]),
      expectedAnchors,
    );
    const linkDocument = allEntityDocuments.find(
      (candidate) =>
        candidate.relativePath === 'links.md' &&
        candidate.contentLanguage === document.contentLanguage,
    );
    assert.equal(linkDocument.title, 'links');
    for (const { id } of entityToc.slice(0, 3)) {
      assert.ok(linkDocument.html.includes(`href="${document.route}#${id}"`));
    }
    const modelsHeading = english ? 'Models&nbsp;and textures' : '모델&nbsp;및 텍스처';
    assert.ok(document.html.includes(`<h2 id="models-and-textures">${modelsHeading}</h2>`));
    const rendered = renderDocumentationPage({
      assets,
      config: { siteOrigin: 'https://ashfox.dev' },
      document,
      documents: [document],
    });
    const tocLinks = [
      ...rendered.matchAll(/<a class="toc-level-\d" href="#([^"]+)">([^<]+)<\/a>/g),
    ];
    const [first, second] = english
      ? [
          'Authoring conventions &amp; hygiene',
          '&quot;Quotes&quot; and &#39;apostrophes&#39; with element &lt;id&gt;',
        ]
      : ['작성 규칙 &amp; 위생', '&quot;인용&quot; 및 &#39;따옴표&#39; element &lt;id&gt;'];
    const expectedLinks = [
      first,
      second,
      english ? 'Models\u00a0and textures' : '모델\u00a0및 텍스처',
      'Named &amp; decimal &amp; hex &amp; &quot;text&quot; &#39;word&#39;',
      'More ≂̸ and &amp;foo; &#39; &#39; &amp;nbsp',
      'Numeric A 가 😀 � � � € €',
      'Literal &amp;amp; and &amp;#39; and &amp;nbsp;',
      '&amp;',
      '&amp;',
    ].map((text, index) => [entityToc[index].id, text]);
    assert.deepEqual(
      tocLinks.map((match) => match.slice(1)),
      [...expectedLinks, ...expectedLinks],
    );
    const searchPath = assets.docsSearch[document.locale.code].slice(1);
    const search = JSON.parse(await readFile(path.join(fixture, searchPath), 'utf8'));
    const searchPage = search.find((page) => page.route === document.route);
    assert.equal(searchPage.title, title);
    assert.deepEqual(
      searchPage.headings,
      document.toc.map((item) => item.text),
    );
  }

  const pageShell = (body) =>
    [
      '<!doctype html><html><head>',
      '<meta name="description" content="Docs">',
      '<meta name="robots" content="index,follow">',
      '<meta property="og:title" content="Docs">',
      '<meta property="og:description" content="Docs">',
      '<meta property="og:url" content="https://ashfox.dev/docs/">',
      '<meta property="og:image" content="https://ashfox.dev/static/og.png">',
      '<meta name="twitter:card" content="summary_large_image">',
      '<link rel="canonical" href="https://ashfox.dev/docs/">',
      '</head><body>',
      body,
      '</body></html>',
    ].join('\n');
  const htmlRoot = path.join(fixture, 'html-check');
  await mkdir(htmlRoot, { recursive: true });
  const uniqueFile = path.join(htmlRoot, 'unique.html');
  const duplicateFile = path.join(htmlRoot, 'duplicate.html');
  await Promise.all([
    writeFile(uniqueFile, pageShell(`${enCollision.html}<a href="#example-2-2">Link</a>`)),
    writeFile(
      duplicateFile,
      pageShell(
        '<h1 id="guide">Guide</h1><h2 id="example-2">Example</h2><h2 id="example-2">Example 2</h2><p id="dup">A</p><p id="dup">B</p><p id="dup">C</p>',
      ),
    ),
  ]);
  const uniqueFailures = [];
  await checkHtmlPages([uniqueFile], htmlRoot, uniqueFailures);
  assert.deepEqual(uniqueFailures, []);

  const duplicateFailures = [];
  await checkHtmlPages([duplicateFile], htmlRoot, duplicateFailures);
  assert.deepEqual(duplicateFailures, [
    `${duplicateFile}: duplicate id "example-2"`,
    `${duplicateFile}: duplicate id "dup"`,
  ]);
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const expectedPublishedDomains = new Map([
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

const assertStudioCallout = (document, domain) => {
  assert.equal(document.studioDomain, domain, document.route);
  const html = renderDocumentationPage({
    assets: { social: { docs: '/og-docs.png' }, css: '/static/site.css', js: '/static/site.js' },
    config: { siteOrigin: 'https://ashfox.io' },
    document,
    documents: [document],
  });
  const label =
    document.locale.code === 'ko'
      ? '스튜디오에서 이 도메인 예제 보기'
      : 'Browse domain examples in Studio';
  const expected = domain
    ? [[`${document.locale.prefix}/assets/?domain=${domain}`, `${label} →`]]
    : [];
  assert.deepEqual(
    [...html.matchAll(/<a class="section-link" href="([^"]+)">([^<]+)<\/a>/g)].map((match) =>
      match.slice(1),
    ),
    expected,
    document.route,
  );
};

const verifyStudioMetadata = async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ashfox-docs-studio-'));
  try {
    const translated = path.join(root, 'translations/ko');
    await mkdir(translated, { recursive: true });
    const source = '# Guide\n';
    const revisions = {};
    for (const file of ['domain.md', 'generic.md']) {
      await writeFile(path.join(root, file), source);
      await writeFile(path.join(translated, file), '# 안내\n');
      revisions[file] = createHash('sha256').update(source).digest('hex');
    }
    await writeFile(path.join(translated, 'revisions.json'), JSON.stringify(revisions));
    const writeCatalog = (studioDomain) =>
      writeFile(
        path.join(root, 'public.json'),
        JSON.stringify([
          {
            id: 'learn',
            label: 'Learn',
            pages: [
              { source: 'domain.md', route: '/docs/renamed/', studioDomain },
              { source: 'generic.md', route: '/docs/models/' },
            ],
          },
        ]),
      );
    for (const domain of ['world', 'tile']) {
      await writeCatalog(domain);
      const documents = await loadAllDocumentation(root);
      assert.equal(documents.length, 4);
      for (const document of documents) {
        assertStudioCallout(document, document.relativePath === 'domain.md' ? domain : undefined);
      }
    }
    for (const invalid of ['unknown', 'all', 'World', '', null, 1, true, ['world']]) {
      await writeCatalog(invalid);
      await assert.rejects(loadAllDocumentation(root), /Invalid studioDomain for domain\.md/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const assertQueryLinkHtml = (doc) => {
  const b = `${doc.locale.prefix}/docs/target/`;
  const checks =
    doc.relativePath === 'README.md'
      ? `href="${b}#unit-types">frag</a> href="${b}?mode=one">qonly</a> href="${b}?mode=one#unit-types">qfrag</a> href="${b}?hash=%23&q=%3F#unit-types">enc</a> href="${b}?hash=%23&q=%3F">encq</a> href="${b}?a=1?b=2#unit-types">litq</a> href="${b}#unit-types-extra-1">fragq</a> href="${b}?mode=one#unit-types">ref</a> src="${b}?mode=one#unit-types"`.split(
          ' ',
        )
      : `href="${doc.locale.prefix}/docs/?tab=cli#start">back</a> href="/showcase/assets/models/tideline_heron.ashfox?v=1#top">show</a> href="https://example.com/b.md?mode=one#Head">ext</a> href="/docs/target/?mode=one#Unit%20Types">root</a> href="?mode=one#Head">q</a> href="?hash=%23&q=%3F">qenc</a> href="#Units">f</a> href="diagram.png?from=target.md#top">asset</a>`.split(
          ' ',
        );
  for (const snippet of checks) assert.ok(doc.html.includes(snippet), snippet);
};

const verifyQueryLinks = async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ashfox-docs-query-'));
  try {
    const koRoot = path.join(root, 'translations/ko');
    await Promise.all([root, koRoot].map((d) => mkdir(path.join(d, 'sub'), { recursive: true })));
    const readme = `# Start\n\n[frag](sub/target.md#Unit%20Types) [qonly](sub/target.md?mode=one) [qfrag](sub/target.md?mode=one#Unit%20Types)\n\n[enc](sub/target.md?hash=%23&q=%3F#Unit%20Types) [encq](sub/target.md?hash=%23&q=%3F) [litq](sub/target.md?a=1?b=2#Unit%20Types)\n\n[fragq](sub/target.md#Unit%20Types?extra=1) [ref][t] ![img][t]\n\n[t]: sub/target.md?mode=one#Unit%20Types`;
    const target = `# Target\n\n## Unit Types\n\n[back](../README.md?tab=cli#Start) [show](../showcase/assets/models/tideline_heron.ashfox?v=1#top)\n\n[ext](https://example.com/b.md?mode=one#Head) [root](/docs/target/?mode=one#Unit%20Types)\n\n[q](?mode=one#Head) [qenc](?hash=%23&q=%3F) [f](#Units) [asset](diagram.png?from=target.md#top)`;
    const pages = [
      { source: 'README.md', route: '/docs/' },
      { source: 'sub/target.md', route: '/docs/target/' },
    ];
    const sha = (s) => createHash('sha256').update(s).digest('hex');
    const revs = JSON.stringify({ 'README.md': sha(readme), 'sub/target.md': sha(target) });
    const files = {
      'public.json': JSON.stringify([{ id: 'learn', label: 'Learn', pages }]),
      'README.md': readme,
      'translations/ko/README.md': readme,
      'sub/target.md': target,
      'translations/ko/sub/target.md': target,
      'sub/private.md': '# Private',
      'translations/ko/revisions.json': revs,
    };
    await Promise.all(Object.entries(files).map(([r, v]) => writeFile(path.join(root, r), v)));
    for (const doc of await loadAllDocumentation(root)) assertQueryLinkHtml(doc);
    const bads =
      'sub/private.md sub/private.md?mode=one sub/private.md?mode=one#sec sub/private.md?hash=%23&q=%3F#sec'.split(
        ' ',
      );
    for (const bad of bads) {
      for (const md of [`[p](${bad})`, `[p][r]\n\n[r]: ${bad}`]) {
        await writeFile(path.join(koRoot, 'README.md'), md);
        await assert.rejects(loadAllDocumentation(root), /links to unpublished sub\/private\.md/);
        await writeFile(path.join(root, 'README.md'), md);
        await assert.rejects(loadDocumentation(root), /links to unpublished sub\/private\.md/);
        await writeFile(path.join(root, 'README.md'), readme);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

await verifyQueryLinks();
await verifyStudioMetadata();
const published = await loadAllDocumentation(
  fileURLToPath(new URL('../../../docs/', import.meta.url)),
);
for (const document of published) {
  if (document.originalRoute === '/docs/guides/vfx/')
    assert.ok(document.description.includes('KHR_materials_unlit'), document.route);
  assertStudioCallout(document, expectedPublishedDomains.get(document.originalRoute));
}
for (const route of expectedPublishedDomains.keys()) {
  assert.deepEqual(
    published
      .filter((document) => document.originalRoute === route)
      .map((document) => document.locale.code),
    ['en', 'ko'],
  );
}
