import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { renderDocumentationPage } from '../src/templates/docs.mjs';
import { pageShell } from '../src/templates/shell.mjs';
import { loadAllDocumentation } from '../src/docs.mjs';
import { localeRegistry } from '../src/locales.mjs';

const assertLocaleLinks = (
  html,
  { canonicalPath, routes, defaultPath, siteOrigin = 'https://ashfox.io' },
) => {
  const head = html.slice(0, html.indexOf('</head>'));
  const canonical = [...head.matchAll(/<link rel="canonical" href="([^"]+)">/g)].map(
    ([, href]) => href,
  );
  const alternates = [
    ...head.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)">/g),
  ].map(([, code, href]) => [code, href]);
  const menu = [...html.matchAll(/<a href="([^"]+)" lang="([^"]+)" data-language-link/g)].map(
    ([, href, code]) => [code, href],
  );
  const expected = routes.map(([code, route]) => [code, siteOrigin + route]);
  if (defaultPath) expected.push(['x-default', siteOrigin + defaultPath]);
  assert.deepEqual(canonical, siteOrigin ? [siteOrigin + canonicalPath] : []);
  assert.deepEqual(menu, routes);
  assert.deepEqual(alternates, expected);
};

const localizedRoutes = (route) => [
  ['en', route],
  ['ko', `/ko${route}`],
];

const shellArgs = {
  active: 'product',
  assets: { css: '/static/site.css', js: '/static/site.js', social: { landing: '/og.png' } },
  body: '<main></main>',
  description: 'Shell test',
  locale: localeRegistry.locales.find((option) => option.code === 'ko'),
  path: '/ko/example/',
  title: 'Shell test',
};
const reorderedRoutes = [
  ['ko', '/ko/example/'],
  ['en', '/different-default/'],
];
const options = (routes) => routes.map(([code, route]) => ({ code, route, label: code }));
for (const siteOrigin of ['https://ashfox.io', '']) {
  const html = pageShell({
    ...shellArgs,
    config: { siteOrigin },
    alternatives: options(reorderedRoutes),
  });
  assertLocaleLinks(html, {
    canonicalPath: shellArgs.path,
    routes: reorderedRoutes,
    defaultPath: '/different-default/',
    siteOrigin,
  });
}
// A single default alternative owns x-default; never invent one for missing routes.
for (const [routes, defaultPath] of [
  [[reorderedRoutes[1]], '/different-default/'],
  [[reorderedRoutes[0]], undefined],
  [[], undefined],
]) {
  const html = pageShell({
    ...shellArgs,
    config: { siteOrigin: 'https://ashfox.io' },
    alternatives: options(routes),
  });
  assertLocaleLinks(html, { canonicalPath: shellArgs.path, routes, defaultPath });
}

let renderedKoHtml;
const fixture = await mkdtemp(path.join(tmpdir(), 'ashfox-locales-'));
try {
  await mkdir(path.join(fixture, 'translations/ko'), { recursive: true });
  const source =
    '# Start\n\nRead [other](other.md#units).\n\n## Stable anchor\n\n```sh\nashfox --version\n```\n';
  const otherSource = '# Other\n\n## Units\n';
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
  await writeFile(path.join(fixture, 'other.md'), otherSource);
  await writeFile(
    path.join(fixture, 'translations/ko/README.md'),
    '# 시작\n\n[다른 문서](other.md#units)\n\n## 안정적인 앵커\n\n{{source-code:0}}\n',
  );
  await writeFile(path.join(fixture, 'translations/ko/other.md'), '# 기타\n\n## 단위\n');
  const readmeRev = createHash('sha256').update(source).digest('hex');
  const otherRev = createHash('sha256').update(otherSource).digest('hex');

  // Negative 1 (K >= 2 locales: en + ko): missing revision entry must fail closed (never fall back to English)
  await writeFile(
    path.join(fixture, 'translations/ko/revisions.json'),
    JSON.stringify({ 'README.md': readmeRev }),
  );
  await assert.rejects(
    loadAllDocumentation(fixture),
    /Missing ko translation revision for other\.md/,
  );

  // Positive (K >= 2 locales: en + ko): complete up-to-date translations load across both locales
  await writeFile(
    path.join(fixture, 'translations/ko/revisions.json'),
    JSON.stringify({ 'README.md': readmeRev, 'other.md': otherRev }),
  );
  const pages = await loadAllDocumentation(fixture);
  const englishDoc = pages.find((page) => page.route === '/docs/');
  const translated = pages.find((page) => page.route === '/ko/docs/');
  const translatedOther = pages.find((page) => page.route === '/ko/docs/other/');
  assert.equal(englishDoc.contentLanguage, 'en');
  assert.equal(translated.contentLanguage, 'ko');
  assert.equal(translatedOther.contentLanguage, 'ko');
  assert.equal('fallback' in translated, false);
  assert.equal('stale' in translated, false);
  assert.match(translated.html, /id="stable-anchor"/);
  assert.match(translated.html, /href="\/ko\/docs\/other\/#units"/);
  assert.match(translated.html, /ashfox --version/);
  for (const defaultPath of ['/docs/', '/docs/other/']) {
    const routes = localizedRoutes(defaultPath);
    for (const [code, canonicalPath] of routes) {
      const document = pages.find((page) => page.route === canonicalPath);
      const html = renderDocumentationPage({
        assets: {
          css: '/assets/test.css',
          js: '/assets/test.js',
          social: { docs: '/og-docs.png' },
        },
        config: { siteOrigin: 'https://ashfox.io' },
        document,
        documents: pages.filter((page) => page.locale.code === code),
      });
      assertLocaleLinks(html, { canonicalPath, routes, defaultPath });
      if (document === translated) renderedKoHtml = html;
    }
  }
  assert.doesNotMatch(renderedKoHtml, /translation-notice|noindex/);

  // Negative 2: stale SHA-256 hash in revisions.json must fail closed immediately
  await writeFile(path.join(fixture, 'README.md'), source + '\nChanged paragraph.\n');
  await assert.rejects(loadAllDocumentation(fixture), /Stale ko translation for README\.md/);

  // Negative 3: missing translated markdown file on disk must fail closed
  await writeFile(path.join(fixture, 'README.md'), source);
  await rm(path.join(fixture, 'translations/ko/other.md'));
  await assert.rejects(loadAllDocumentation(fixture), { code: 'ENOENT' });

  // Negative 4: unknown source-code block index must fail closed
  await writeFile(path.join(fixture, 'translations/ko/other.md'), '# 기타\n\n## 단위\n');
  await writeFile(path.join(fixture, 'translations/ko/README.md'), '# 시작\n\n{{source-code:99}}');
  await assert.rejects(loadAllDocumentation(fixture), /Unknown source code block/);
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const output = new URL('../dist/', import.meta.url);
const english = await readFile(new URL('docs/index.html', output), 'utf8');
const korean = await readFile(new URL('ko/docs/index.html', output), 'utf8');
assert.match(english, /<html lang="en">/);
assert.match(korean, /<html lang="ko">/);
assert.doesNotMatch(korean, /translation-notice|noindex/);
assert.match(renderedKoHtml, /<div lang="ko"/);
console.log(
  'Docs locales: fail-closed missing/stale checks, same-page switch, stable anchors, shared code, canonical/hreflang pass',
);

for (const route of ['', 'ko/']) {
  const html = await readFile(new URL(`${route}index.html`, output), 'utf8');
  assert.match(html, /class="language-menu" data-language-menu/);
  assert.doesNotMatch(html, /class="docs-languages"/);
  assert.ok(html.includes(`href="/${route}#start"`));
  assert.doesNotMatch(html, />undefined</);
}
assert.doesNotMatch(korean, /class="docs-languages"/);
assert.match(korean, /class="language-menu" data-language-menu/);
const englishLanding = await readFile(new URL('index.html', output), 'utf8');
const englishStudio = await readFile(new URL('assets/index.html', output), 'utf8');
const koreanLanding = await readFile(new URL('ko/index.html', output), 'utf8');
const koreanStudio = await readFile(new URL('ko/assets/index.html', output), 'utf8');
for (const [defaultPath, en, ko] of [
  ['/', englishLanding, koreanLanding],
  ['/assets/', englishStudio, koreanStudio],
  ['/docs/', english, korean],
]) {
  const routes = localizedRoutes(defaultPath);
  for (const [html, canonicalPath] of [
    [en, defaultPath],
    [ko, `/ko${defaultPath}`],
  ]) {
    assertLocaleLinks(html, { canonicalPath, routes, defaultPath });
  }
}
const missing = await readFile(new URL('404.html', output), 'utf8');
assert.doesNotMatch(missing, /<link rel="alternate" hreflang=/);
assert.match(missing, /href="\/" lang="en" data-language-link/);
assert.match(missing, /href="\/ko\/" lang="ko" data-language-link/);

assert.match(englishLanding, /<h1 id="hero-title">Assets as Code\.<\/h1>/);
assert.match(englishLanding, /Ask your coding agent for game assets\./);
assert.match(englishLanding, /One request\. Readable source\. A real asset\./);
assert.match(englishLanding, /Agents write\. Ashfox checks\. You ship\./);
assert.match(englishLanding, /Ships to your engine/);
assert.doesNotMatch(englishLanding, />Greet<|voxel games|—/);
assert.match(koreanLanding, /<h1 id="hero-title">Assets as Code\.<\/h1>/);
assert.match(koreanLanding, /코딩 에이전트에게 게임 에셋을 요청하세요\./);
assert.match(koreanLanding, /요청 한 줄, 읽을 수 있는 소스, 실제 에셋\./);
assert.match(koreanLanding, /에이전트가 쓰고, Ashfox가 검사하고, 사람이 납품합니다\./);
assert.match(koreanLanding, /엔진으로 바로 내보내기/);
assert.doesNotMatch(koreanLanding, /인사하기|그리핀 살펴보기|한 줄 복붙으로 시작하세요|—/);
assert.doesNotMatch(englishLanding, /data-quickstart-tab|data-copy-cli|qs-panel-cli/);
assert.doesNotMatch(koreanLanding, /data-quickstart-tab|data-copy-cli|qs-panel-cli/);
for (const [label, html] of [
  ['en', englishLanding],
  ['ko', koreanLanding],
]) {
  const order = [
    '<section class="hero" id="start"',
    'id="stage"',
    'id="how"',
    'id="engines"',
    'class="section finale"',
  ].map((marker) => html.indexOf(marker));
  assert.ok(
    order[0] !== -1 && order.every((idx, i) => i === 0 || idx > order[i - 1]),
    `${label} landing <main> section order mismatch`,
  );
}
assert.match(koreanStudio, /에셋 스튜디오/);
for (const [control, en, ko, groupAttrs = ''] of [
  ['data-domain-tab', 'Filter by asset domain', '에셋 도메인 필터'],
  ['data-hud-backdrop', 'Backdrop', '배경'],
  ['data-hud-cam-mode', 'Camera', '카메라'],
  ['data-hud-cam', 'Camera', '카메라'],
  ['data-hud-lod', 'LOD', 'LOD'],
  ['data-motion-speed', 'Speed', '재생 속도'],
  ['data-2d-backdrop', 'Backdrop', '배경'],
  ['data-2d-zoom', 'Zoom', '확대/축소', ' data-2d-canvas-controls hidden'],
  ['data-crosshair-bg', 'Backdrop', '배경'],
]) {
  for (const [html, label] of [
    [englishStudio, en],
    [koreanStudio, ko],
  ]) {
    const group = new RegExp(
      `role="group" aria-label="${label}"${groupAttrs}>\\s*<button [^>]* ${control}="`,
    );
    assert.match(html, group, `Expected ${control} group to be labelled "${label}"`);
  }
}
for (const [html, label] of [
  [englishStudio, 'Pixel Grid'],
  [koreanStudio, '픽셀 그리드'],
]) {
  const grid = new RegExp(
    `data-2d-canvas-controls hidden>\\s*<button [^>]*data-2d-grid aria-pressed="false">${label}</button>`,
  );
  assert.match(html, grid, `Expected hidden pixel grid control to be labelled "${label}"`);
}
for (const [label, html, tabs] of [
  ['en', englishStudio, ['All', 'Models', 'Structures', 'VFX', 'Sprites', 'Tiles', 'SFX']],
  ['ko', koreanStudio, ['전체', '모델', '건축물', 'VFX', '스프라이트', '타일', 'SFX']],
]) {
  assert.match(html, /data-studio-app/, `${label} studio missing data-studio-app`);
  assert.doesNotMatch(html, />undefined</, `${label} studio leaked >undefined<`);
  assert.doesNotMatch(html, /\bundefined\b/, `${label} studio leaked undefined`);
  for (const tab of tabs) {
    assert.ok(html.includes(tab), `${label} studio missing tab label: ${tab}`);
  }
  assert.doesNotMatch(html, /std\/ (Library|라이브러리)/u, `${label} studio still offers std/`);
}
assert.match(
  await readFile(new URL('sitemap.xml', output), 'utf8'),
  /<loc>https:\/\/ashfox.io\/ko\/<\/loc>/,
);
