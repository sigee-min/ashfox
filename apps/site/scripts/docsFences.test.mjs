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
  await writePages(
    [
      '# Fences',
      '```js\nconst a = 1 < 2;\n```',
      '  ~~~text\n  tilde\n  ~~~',
      '````text\n```js\ninner\n```\n````',
    ].join('\n\n'),
    '# 코드\n\n{{source-code:2}}\n\n{{source-code:0}}\n\n{{source-code:1}}',
  );
  const [en, ko] = await loadAllDocumentation(fixture);
  const enCodes = codeHtml(en.html);
  assert.deepEqual(enCodes, [
    '<pre><code class="language-js">const a = 1 &lt; 2;\n</code></pre>',
    '<pre><code class="language-text">  tilde\n</code></pre>',
    '<pre><code class="language-text">```js\ninner\n```\n</code></pre>',
  ]);
  assert.deepEqual(codeHtml(ko.html), [enCodes[2], enCodes[0], enCodes[1]]);
  await writeFile(path.join(translationRoot, 'README.md'), '# 코드\n\n{{source-code:9}}');
  await assert.rejects(loadDocumentation(fixture, korean), {
    message: 'Unknown source code block: README.md:9',
  });
} finally {
  await rm(fixture, { recursive: true, force: true });
}
