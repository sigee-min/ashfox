import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { renderDocumentationPage } from '../src/templates/docs.mjs';
import { loadAllDocumentation } from '../src/docs.mjs';

let fallbackHtml;
const fixture = await mkdtemp(path.join(tmpdir(), 'ashfox-locales-'));
try {
  await mkdir(path.join(fixture, 'translations/ko'), { recursive: true });
  const source =
    '# Start\n\nRead [other](other.md#units).\n\n## Stable anchor\n\n```sh\nashfox --version\n```\n';
  await writeFile(
    path.join(fixture, 'public.json'),
    JSON.stringify([
      {
        id: 'start',
        label: 'Start',
        pages: [
          { source: 'README.md', route: '/docs/' },
          { source: 'other.md', route: '/docs/other/' },
        ],
      },
    ]),
  );
  await writeFile(path.join(fixture, 'README.md'), source);
  await writeFile(path.join(fixture, 'other.md'), '# Other\n\n## Units\n');
  await writeFile(
    path.join(fixture, 'translations/ko/README.md'),
    '# 시작\n\n[다른 문서](other.md#units)\n\n## 안정적인 앵커\n\n{{source-code:0}}\n',
  );
  const revision = createHash('sha256').update(source).digest('hex');
  await writeFile(
    path.join(fixture, 'translations/ko/revisions.json'),
    JSON.stringify({ 'README.md': revision }),
  );
  let pages = await loadAllDocumentation(fixture);
  const translated = pages.find((page) => page.route === '/ko/docs/');
  const fallback = pages.find((page) => page.route === '/ko/docs/other/');
  assert.equal(translated.contentLanguage, 'ko');
  assert.equal(translated.stale, false);
  assert.match(translated.html, /id="stable-anchor"/);
  assert.match(translated.html, /href="\/ko\/docs\/other\/#units"/);
  assert.match(translated.html, /ashfox --version/);
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.contentLanguage, 'en');
  fallbackHtml = renderDocumentationPage({
    assets: { css: '/assets/test.css', js: '/assets/test.js', social: { docs: '/og-docs.png' } },
    config: { siteOrigin: 'https://ashfox.io' },
    document: fallback,
    documents: pages.filter((page) => page.locale.code === 'ko'),
  });
  assert.equal(fallback.alternatives.find((locale) => locale.code === 'ko').translated, false);
  await writeFile(path.join(fixture, 'README.md'), source + '\nChanged paragraph.\n');
  pages = await loadAllDocumentation(fixture);
  assert.equal(pages.find((page) => page.route === '/ko/docs/').stale, true);
  assert.equal(pages.find((page) => page.route === '/ko/docs/').contentLanguage, 'en');
  await writeFile(path.join(fixture, 'README.md'), source);
  await writeFile(path.join(fixture, 'translations/ko/README.md'), '# 시작\n\n{{source-code:99}}');
  await assert.rejects(loadAllDocumentation(fixture), /Unknown source code block/);
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const output = new URL('../dist/', import.meta.url);
const english = await readFile(new URL('docs/index.html', output), 'utf8');
const korean = await readFile(new URL('ko/docs/index.html', output), 'utf8');
const fallback = fallbackHtml;
assert.match(english, /<html lang="en">/);
assert.match(korean, /<html lang="ko">/);
assert.match(korean, /hreflang="en" href="https:\/\/ashfox.io\/docs\/"/);
assert.match(korean, /hreflang="ko" href="https:\/\/ashfox.io\/ko\/docs\/"/);
assert.match(korean, /rel="canonical" href="https:\/\/ashfox.io\/ko\/docs\/"/);
assert.match(korean, /href="\/docs\/" lang="en"/);
assert.match(fallback, /name="robots" content="noindex,follow"/);
assert.match(fallback, /rel="canonical" href="https:\/\/ashfox.io\/docs\/other\/"/);
assert.doesNotMatch(fallback, /hreflang="ko"/);
assert.match(fallback, /아직 한국어로 번역되지/);
assert.match(fallback, /<div lang="en"/);
console.log(
  'Docs locales: same-page switch, stable anchors, shared code, stale and missing translations, canonical/hreflang pass',
);

for (const route of ['', 'ko/']) {
  const html = await readFile(new URL(`${route}index.html`, output), 'utf8');
  assert.match(html, /class="language-menu" data-language-menu/);
  assert.doesNotMatch(html, /class="docs-languages"/);
  assert.match(html, /hreflang="ko" href="https:\/\/ashfox.io\/ko\/"/);
  assert.match(html, new RegExp(`rel="canonical" href="https://ashfox.io/${route}"`));
  assert.ok(html.includes(`href="/${route}#quick-start"`));
  assert.doesNotMatch(html, />undefined</);
}
assert.doesNotMatch(korean, /class="docs-languages"/);
assert.match(korean, /class="language-menu" data-language-menu/);
const englishLanding = await readFile(new URL('index.html', output), 'utf8');
const englishStudio = await readFile(new URL('assets/index.html', output), 'utf8');
const koreanLanding = await readFile(new URL('ko/index.html', output), 'utf8');
const koreanStudio = await readFile(new URL('ko/assets/index.html', output), 'utf8');
assert.match(englishLanding, /<h1>Assets as Code\.<\/h1>/);
assert.match(
  englishLanding,
  /Compile 3D models, structures, VFX, sprites, and stereo audio from code\./,
);
assert.match(englishLanding, /Five domains in one typed compiler\./);
assert.match(englishLanding, /Drop directly into your engine\./);
assert.match(englishLanding, /Verify every build before it ships\./);
assert.match(englishLanding, /Wing Display/);
assert.match(englishLanding, /Wing Flap/);
assert.doesNotMatch(englishLanding, />Greet</);
assert.doesNotMatch(englishLanding, /—/);
assert.match(koreanLanding, /<h1>Assets as Code\.<\/h1>/);
assert.match(
  koreanLanding,
  /결정론적 소스 문법으로 3D 모델, 건축물, VFX, 2D 스프라이트, 스테레오 오디오를 컴파일합니다\./,
);
assert.match(koreanLanding, /하나의 컴파일러로 다섯 가지 도메인을\./);
assert.match(koreanLanding, /사용 중인 엔진에 바로 연결하세요\./);
assert.match(koreanLanding, /배포 전 모든 에셋을 자동 검증합니다\./);
assert.match(koreanLanding, /날개 전개/);
assert.match(koreanLanding, /날개짓/);
assert.doesNotMatch(koreanLanding, /인사하기|그리핀 살펴보기|한 줄 복붙으로 시작하세요|—/);
assert.doesNotMatch(englishLanding, /data-quickstart-tab|data-copy-cli|qs-panel-cli/);
assert.doesNotMatch(koreanLanding, /data-quickstart-tab|data-copy-cli|qs-panel-cli/);
for (const [label, html] of [
  ['en', englishLanding],
  ['ko', koreanLanding],
]) {
  const heroIdx = html.indexOf('<section class="world-hero"');
  const stageSectionIdx = html.indexOf('<section class="landing-section diff-stage-section"');
  const stageIdx = html.indexOf('id="stage"');
  const domainsIdx = html.indexOf('id="domains"');
  const enginesIdx = html.indexOf('id="engines"');
  const workflowIdx = html.indexOf('id="workflow"');
  const finaleIdx = html.indexOf('class="landing-finale"');
  assert.ok(
    heroIdx !== -1 &&
      stageSectionIdx > heroIdx &&
      stageIdx > stageSectionIdx &&
      domainsIdx > stageIdx &&
      enginesIdx > domainsIdx &&
      workflowIdx > enginesIdx &&
      finaleIdx > workflowIdx,
    `${label} landing <main> section order mismatch`,
  );
}
assert.match(koreanStudio, /에셋 스튜디오/);
for (const [label, html, tabs] of [
  [
    'en',
    englishStudio,
    ['All', 'Models', 'Structures', 'VFX', 'Sprites', 'Tiles', 'SFX', 'std/ Library'],
  ],
  [
    'ko',
    koreanStudio,
    ['전체', '모델', '건축물', 'VFX', '스프라이트', '타일', 'SFX', 'std/ 라이브러리'],
  ],
]) {
  assert.match(html, /data-studio-app/, `${label} studio missing data-studio-app`);
  assert.doesNotMatch(html, />undefined</, `${label} studio leaked >undefined<`);
  assert.doesNotMatch(html, /\bundefined\b/, `${label} studio leaked undefined`);
  for (const tab of tabs) {
    assert.ok(html.includes(tab), `${label} studio missing tab label: ${tab}`);
  }
}
assert.match(
  await readFile(new URL('sitemap.xml', output), 'utf8'),
  /<loc>https:\/\/ashfox.io\/ko\/<\/loc>/,
);
