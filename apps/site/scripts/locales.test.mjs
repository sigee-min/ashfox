import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { escapeHtml } from '@ashfox/internal-contracts';
import { createHash } from 'node:crypto';
import { renderDocumentationPage } from '../src/templates/docs.mjs';
import { renderAssetsPage } from '../src/templates/assets.mjs';
import { renderLandingPage } from '../src/templates/landing.mjs';
import { buildAgentPrompt, buildUseSnippets } from '../src/studio/snippets.js';
import { pageShell } from '../src/templates/shell.mjs';
import { loadAllDocumentation } from '../src/docs.mjs';
import { localeRegistry } from '../src/locales.mjs';
import { siteMessages } from '../src/messages.mjs';
import { checkSetupButtons } from './check/landing.mjs';

// Import the same build-time modules with isolated JSON fixtures, so each
// failure exercises module initialization rather than a separate test validator.
const withCatalogFixture = async (mutate, exercise) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ashfox-catalogs-'));
  try {
    const sourceRoot = path.join(root, 'apps/site/src');
    const registry = structuredClone(localeRegistry);
    const catalogs = Object.fromEntries(
      registry.locales.map((locale) => [locale.code, { ...siteMessages(locale) }]),
    );
    mutate(registry, catalogs);
    await mkdir(path.join(sourceRoot, 'messages'), { recursive: true });
    await mkdir(path.join(root, 'docs'), { recursive: true });
    await Promise.all([
      ...['locales.mjs', 'messages.mjs'].map((file) =>
        copyFile(new URL(`../src/${file}`, import.meta.url), path.join(sourceRoot, file)),
      ),
      writeFile(path.join(root, 'docs/locales.json'), JSON.stringify(registry)),
      ...Object.entries(catalogs).map(([code, catalog]) =>
        writeFile(path.join(sourceRoot, `messages/${code}.json`), JSON.stringify(catalog)),
      ),
    ]);
    await exercise(() => import(pathToFileURL(path.join(sourceRoot, 'messages.mjs')).href));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const rejectsCatalogFixture = (mutate, expected) =>
  withCatalogFixture(mutate, (load) => assert.rejects(load(), expected));

// Removing a consumer key from both locales used to pass parity checks.
for (const key of ['copy', 'copied', 'studioPageRange', 'docsSearchLabel', 'instruction']) {
  await rejectsCatalogFixture(
    (_, catalogs) => {
      for (const catalog of Object.values(catalogs)) delete catalog[key];
    },
    new RegExp(`Missing or invalid translation: messages/en.json:${key}`),
  );
}
for (const [group, key] of [
  ['ui', 'copyCode'],
  ['sections', 'start'],
]) {
  await rejectsCatalogFixture(
    (registry) => {
      for (const locale of registry.locales) delete locale[group][key];
    },
    new RegExp(`Missing or invalid translation: docs/locales.json:en.${group}:${key}`),
  );
}

// Equal counts with the same wrong keys in both catalogs do not satisfy the contract.
await rejectsCatalogFixture((_, catalogs) => {
  for (const catalog of Object.values(catalogs)) {
    delete catalog.retry;
    catalog.unknown = 'Retry';
  }
}, /Missing or invalid translation: messages\/en.json:retry/);

// Docs cannot redeclare either shared action, and the landing alias is retired.
for (const key of ['copy', 'copied']) {
  await rejectsCatalogFixture(
    (registry) => {
      for (const locale of registry.locales) locale.ui[key] = siteMessages(locale)[key];
    },
    new RegExp(`Unexpected translation: docs/locales.json:en.ui:${key}`),
  );
}
await rejectsCatalogFixture((_, catalogs) => {
  for (const catalog of Object.values(catalogs)) catalog.copyInstruction = catalog.copy;
}, /Unexpected translation: messages\/en.json:copyInstruction/);

// Validate against actual interpolation requirements, not just the other locale.
// Reordering is permitted (Korean uses a different order); loss, renames,
// additions, malformed or repeated tokens would leave unresolved UI strings.
await withCatalogFixture(
  (_, catalogs) => {
    catalogs.en.studioPageRange = '{total}: {to}–{from}';
    catalogs.ko.studioPageRange = '{from}–{to} / {total}';
  },
  async (load) => {
    const { siteMessages: messages } = await load();
    assert.equal(messages({ code: 'en' }).studioPageRange, '{total}: {to}–{from}');
    assert.equal(messages({ code: 'ko' }).studioPageRange, '{from}–{to} / {total}');
  },
);
for (const value of [
  '{from}–{to}',
  '{first}–{to} of {total}',
  '{from}–{to} of {total} {extra}',
  '{from}–{to} of {total} {total}',
  '{from}–{to} of {total}}',
]) {
  for (const code of ['en', 'ko']) {
    await rejectsCatalogFixture(
      (_, catalogs) => {
        catalogs[code].studioPageRange = value;
      },
      new RegExp(`Invalid placeholders in messages/${code}.json:studioPageRange`),
    );
  }
}
await rejectsCatalogFixture((_, catalogs) => {
  for (const catalog of Object.values(catalogs)) catalog.previewAssetLabel = 'Preview';
}, /Invalid placeholders in messages\/en.json:previewAssetLabel/);
await rejectsCatalogFixture((_, catalogs) => {
  catalogs.ko.copy = '{action}';
}, /Invalid placeholders in messages\/ko.json:copy/);
await rejectsCatalogFixture((registry) => {
  registry.locales.find(({ code }) => code === 'ko').ui.copyFailed = '{error}';
}, /Invalid placeholders in docs\/locales.json:ko.ui:copyFailed/);
await rejectsCatalogFixture((_, catalogs) => {
  catalogs.ko.copied = '   ';
}, /Missing or invalid translation: messages\/ko.json:copied/);
for (const code of ['en', 'ko']) {
  await rejectsCatalogFixture(
    (_, catalogs) => {
      catalogs[code].instruction = 'Read a hardcoded URL instead.';
    },
    new RegExp(`Invalid placeholders in messages/${code}.json:instruction`),
  );
}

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

// A deployment override drives canonical URLs, both landing copy bars, and
// the guide URL projected into Studio for both agent-copy entry points.
for (const siteOrigin of ['https://preview.example:8443', 'http://localhost:4173/']) {
  const origin = new URL(siteOrigin).origin;
  const config = { siteOrigin };
  const guide = `${origin}/agent.md`;
  const entry = {
    domain: 'model',
    sourceHref: '/showcase/fox%20sample.ashfox?raw=1',
    outputHref: '/media/catalog/fox.glb',
  };
  const assets = { css: '/style.css', js: '/site.js', social: { landing: '/og.png' } };
  for (const locale of localeRegistry.locales) {
    const options = { assets, config, locale };
    const landing = renderLandingPage(options);
    const studio = renderAssetsPage({ ...options, catalog: [] });
    for (const [html, route] of [
      [landing, '/'],
      [studio, '/assets/'],
    ]) {
      assertLocaleLinks(html, {
        canonicalPath: locale.prefix + route,
        routes: localizedRoutes(route),
        defaultPath: route,
        siteOrigin: origin,
      });
    }
    const instruction = escapeHtml(
      siteMessages(locale).instruction.replace('{agentGuideUrl}', guide),
    );
    assert.deepEqual(instruction.match(/https?:\/\/\S+/g), [guide]);
    assert.deepEqual(
      [...landing.matchAll(/data-instruction="([^"]+)"/g)].map((m) => m[1]),
      [instruction, instruction],
    );
    assert.deepEqual(
      [...landing.matchAll(/class="prompt-text">([^<]*)</g)].map((m) => m[1]),
      [instruction, instruction],
    );
    const failures = [];
    checkSetupButtons(landing, locale, failures);
    assert.deepEqual(failures, []);
    checkSetupButtons(
      landing.replace(`data-instruction="${instruction}"`, 'data-instruction="stale"'),
      locale,
      failures,
    );
    assert.match(failures[0], /every setup button must copy the current agent instruction/);
    const bootstrap = studio.match(/data-agent-guide-url="([^"]+)"/u)?.[1];
    assert.equal(bootstrap, guide);
    const prompt = buildAgentPrompt(entry, locale.code, bootstrap);
    assert.deepEqual(prompt.match(/https?:\/\/\S+/g), [guide, origin + entry.sourceHref]);
    assert.equal(buildUseSnippets(entry, locale.code, {}, bootstrap)[0].code, prompt);
    assert.throws(() => buildAgentPrompt(entry, locale.code, undefined), TypeError);
  }
}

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
// Both locales and all three rendered surfaces use the same action catalog.
// The documentation-specific accessible label and error feedback remain separate.
for (const [code, docs, landing, studio] of [
  ['en', english, englishLanding, englishStudio],
  ['ko', korean, koreanLanding, koreanStudio],
]) {
  const locale = localeRegistry.locales.find((option) => option.code === code);
  const messages = siteMessages(locale);
  const copy = escapeHtml(messages.copy);
  const copied = escapeHtml(messages.copied);
  assert.ok(docs.includes(`data-copy-label="${copy}" data-copied-label="${copied}"`));
  assert.ok(docs.includes(`data-copy-code-label="${escapeHtml(locale.ui.copyCode)}"`));
  assert.ok(docs.includes(`data-copy-failed-label="${escapeHtml(locale.ui.copyFailed)}"`));
  const landingState = `data-default-state="${copy}" data-copied-state="${copied}">${copy}</span>`;
  assert.equal(landing.split(landingState).length - 1, 2);
  assert.ok(studio.includes(`data-copy-asset-source disabled>${copy}</button>`));
  // Studio's inspector consumes the serialized site dictionary for click feedback.
  assert.ok(studio.includes(`data-site-copy="${escapeHtml(JSON.stringify(messages))}"`));
  assert.notEqual(messages.copyFailed, locale.ui.copyFailed);
  assert.notEqual(messages.copySuccess, messages.copied);
}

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
