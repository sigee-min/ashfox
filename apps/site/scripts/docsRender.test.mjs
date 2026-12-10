import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadAllDocumentation } from '../src/docs.mjs';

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
} finally {
  await rm(fixture, { recursive: true, force: true });
}
