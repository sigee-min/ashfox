import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadAllDocumentation, loadDocumentation } from '../src/docs.mjs';
import { localeRegistry } from '../src/locales.mjs';

const verifyDestinationQueries = async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ashfox-docs-query-'));
  try {
    const translated = path.join(root, 'translations/ko');
    for (const directory of [root, translated]) {
      await mkdir(path.join(directory, 'guides'), { recursive: true });
    }
    const cases = [
      ['../target.md?mode=one', '/docs/target/?mode=one'],
      ['../target.md?mode=one#Some%20Heading', '/docs/target/?mode=one#some-heading'],
      ['../target.md#Some%20Heading', '/docs/target/#some-heading'],
      [
        '../target.md?next=%23part%3Fmode%3Done&mode=two#Some%20Heading',
        '/docs/target/?next=%23part%3Fmode%3Done&mode=two#some-heading',
      ],
      ['../target.md?', '/docs/target/?'],
      ['../target.md#Some?Heading', '/docs/target/#some-heading'],
      ['https://example.com/target.md?mode=one#Some%20Heading'],
      ['/target.md?mode=one#Some%20Heading'],
      ['//example.com/target.md?mode=one#Some%20Heading'],
      ['?mode=one#Some%20Heading'],
      ['#Some%20Heading'],
      ['image.png?mode=one#part'],
      ['../../showcase/example.png?mode=one#part', '/showcase/example.png?mode=one#part'],
    ];
    const source = '# Links\n\n' + cases.map(([href], i) => `[Link ${i}](${href})`).join('\n\n');
    const target = '# Target\n\n## Some Heading\n';
    const revisions = {};
    for (const [file, markdown] of [
      ['guides/links.md', source],
      ['target.md', target],
    ]) {
      await writeFile(path.join(root, file), markdown);
      await writeFile(
        path.join(translated, file),
        markdown
          .replace('# Links', '# 링크')
          .replace('# Target', '# 대상')
          .replace('## Some Heading', '## 제목'),
      );
      revisions[file] = createHash('sha256').update(markdown).digest('hex');
    }
    await writeFile(path.join(translated, 'revisions.json'), JSON.stringify(revisions));
    await writeFile(
      path.join(root, 'public.json'),
      JSON.stringify([
        {
          id: 'learn',
          label: 'Learn',
          pages: [
            { source: 'guides/links.md', route: '/docs/links/' },
            { source: 'target.md', route: '/docs/target/' },
          ],
        },
      ]),
    );
    const documents = await loadAllDocumentation(root);
    for (const document of documents.filter((page) => page.relativePath === 'guides/links.md')) {
      const expected = cases.map(([href, resolved], i) => [
        resolved?.startsWith('/docs/') ? document.locale.prefix + resolved : (resolved ?? href),
        `Link ${i}`,
      ]);
      assert.deepEqual(
        [...document.html.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map((match) =>
          match.slice(1),
        ),
        expected,
      );
    }
    for (const suffix of ['', '?mode=one', '?mode=one#Some%20Heading']) {
      const invalid = `# Links\n\n[Missing](../missing.md${suffix})`;
      await writeFile(path.join(root, 'guides/links.md'), invalid);
      await writeFile(path.join(translated, 'guides/links.md'), invalid);
      revisions['guides/links.md'] = createHash('sha256').update(invalid).digest('hex');
      await writeFile(path.join(translated, 'revisions.json'), JSON.stringify(revisions));
      for (const locale of localeRegistry.locales) {
        await assert.rejects(
          loadDocumentation(root, locale),
          /Public document guides\/links\.md links to unpublished missing\.md\./,
        );
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

await verifyDestinationQueries();
