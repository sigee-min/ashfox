import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadAllDocumentation } from '../src/docs.mjs';
import { loadDocumentation } from '../src/documentation.mjs';
import { localeRegistry } from '../src/locales.mjs';

const fixture = await mkdtemp(path.join(tmpdir(), 'ashfox-docs-fences-'));
const translationRoot = path.join(fixture, 'translations', 'ko');
const korean = localeRegistry.locales.find((locale) => locale.code === 'ko');
const writePages = async (original, translated) => {
  await Promise.all([
    writeFile(path.join(fixture, 'README.md'), original),
    writeFile(path.join(translationRoot, 'README.md'), translated),
    writeFile(
      path.join(translationRoot, 'revisions.json'),
      JSON.stringify({ 'README.md': createHash('sha256').update(original).digest('hex') }),
    ),
  ]);
};
const codeHtml = (html) => html.match(/<pre><code[\s\S]*?<\/code><\/pre>/g) ?? [];

try {
  await mkdir(translationRoot, { recursive: true });
  await writeFile(
    path.join(fixture, 'public.json'),
    JSON.stringify([
      { id: 'learn', label: 'Learn', pages: [{ source: 'README.md', route: '/docs/' }] },
    ]),
  );
  const blocks = [];
  const expected = [];
  for (const delimiter of ['`', '~']) {
    for (const indentation of [0, 1, 2, 3]) {
      for (const closingLength of [3, 5]) {
        const indent = ' '.repeat(indentation);
        const value = `block ${blocks.length} <tag> & value`;
        blocks.push(
          `${indent}${delimiter.repeat(3)}js example\n${indent}${value}\n${indent}  preserved\n${indent}${delimiter.repeat(closingLength)}`,
        );
        // Preserve Marked's existing tilde-fence indentation in both locales.
        const renderedIndent = delimiter === '~' ? indent : '';
        expected.push(
          `<pre><code class="language-js">${renderedIndent}${value.replace('<tag> &', '&lt;tag&gt; &amp;')}\n${renderedIndent}  preserved\n</code></pre>`,
        );
      }
    }
  }
  blocks.push('````text\n```js\ninner\n```\n~~~~\n````');
  expected.push('<pre><code class="language-text">```js\ninner\n```\n~~~~\n</code></pre>');
  const source = ['# Fences', ...blocks].join('\n\n');
  const translation = ['# 코드', ...blocks.map((_, index) => `{{source-code:${index}}}`)].join(
    '\n\n',
  );
  await writePages(source, translation);
  // Check English independently so a translation failure cannot hide renderer support.
  assert.deepEqual(codeHtml((await loadDocumentation(fixture))[0].html), expected);
  for (const document of await loadAllDocumentation(fixture)) {
    assert.deepEqual(codeHtml(document.html), expected, document.contentLanguage);
  }

  await writePages(
    [
      '# Fences',
      '~~~ ~js title=`demo`\ntilde language\n~~~',
      'Following English prose.',
      String.raw`~~~ js\\+tag` + '\nbackslash in language\n~~~',
      'More English prose.',
    ].join('\n\n'),
    '# 코드\n\n{{source-code:0}}\n\n첫 번째 한국어 문단입니다.\n\n{{source-code:1}}\n\n두 번째 한국어 문단입니다.',
  );
  const [infoEnglish, infoTranslated] = await loadAllDocumentation(fixture);
  assert.deepEqual(codeHtml(infoEnglish.html), [
    '<pre><code class="language-~js">tilde language\n</code></pre>',
    '<pre><code class="language-js\\+tag">backslash in language\n</code></pre>',
  ]);
  assert.deepEqual(codeHtml(infoTranslated.html), codeHtml(infoEnglish.html));
  assert.ok(infoTranslated.html.includes('<p>첫 번째 한국어 문단입니다.</p>'));
  assert.ok(infoTranslated.html.includes('<p>두 번째 한국어 문단입니다.</p>'));

  const excluded = [
    'Inline ```js is prose, as is ~~~text.',
    '- list item\n\n  ```js\n  nested list\n  ```',
    '> ~~~js\n> nested quote\n> ~~~',
    '    ordinary indented code\n    ```js\n    not a fence\n    ```',
  ];
  const first = '```js\nfirst\n```';
  const second = '~~~text\nsecond\n~~~';
  await writePages(
    ['# Fences', first, ...excluded, second].join('\n\n'),
    '# 코드\n\n{{source-code:1}}\n\n{{source-code:0}}\n\n{{source-code:1}}',
  );
  const [english, translated] = await loadAllDocumentation(fixture);
  assert.equal(codeHtml(english.html).length, 5);
  assert.deepEqual(codeHtml(translated.html), [
    '<pre><code class="language-text">second\n</code></pre>',
    '<pre><code class="language-js">first\n</code></pre>',
    '<pre><code class="language-text">second\n</code></pre>',
  ]);
  await writeFile(path.join(translationRoot, 'README.md'), '# 코드\n\n{{source-code:2}}');
  await assert.rejects(loadDocumentation(fixture, korean), {
    message: 'Unknown source code block: README.md:2',
  });

  await writePages(
    '# Fences\n\n```js\nconst status = "eof";\n// inner ``` and ~~~~',
    '# 코드\n\n{{source-code:0}}\n\n첫 번째 한국어 문단입니다.\n\n{{source-code:0}}\n\n두 번째 한국어 문단입니다.',
  );
  const [eofEnglish, eofTranslated] = await loadAllDocumentation(fixture);
  const expectedEofCode =
    '<pre><code class="language-js">const status = &quot;eof&quot;;\n// inner ``` and ~~~~\n</code></pre>';
  assert.deepEqual(codeHtml(eofEnglish.html), [expectedEofCode]);
  assert.deepEqual(codeHtml(eofTranslated.html), [expectedEofCode, expectedEofCode]);
  assert.ok(eofTranslated.html.includes('<p>첫 번째 한국어 문단입니다.</p>'));
  assert.ok(eofTranslated.html.includes('<p>두 번째 한국어 문단입니다.</p>'));
} finally {
  await rm(fixture, { recursive: true, force: true });
}
