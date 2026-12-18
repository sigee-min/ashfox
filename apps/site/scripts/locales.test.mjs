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

const withCatalogFixture = async (mutate, exercise) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ashfox-catalogs-'));
  try {
    const srcRoot = path.join(root, 'apps/site/src');
    const registry = structuredClone(localeRegistry);
    const catalogs = Object.fromEntries(
      registry.locales.map((l) => [l.code, { ...siteMessages(l) }]),
    );
    mutate(registry, catalogs);
    await mkdir(path.join(srcRoot, 'messages'), { recursive: true });
    await mkdir(path.join(root, 'docs'), { recursive: true });
    await Promise.all([
      ...['locales.mjs', 'messages.mjs'].map((f) =>
        copyFile(new URL(`../src/${f}`, import.meta.url), path.join(srcRoot, f)),
      ),
      writeFile(path.join(root, 'docs/locales.json'), JSON.stringify(registry)),
      ...Object.entries(catalogs).map(([c, cat]) =>
        writeFile(path.join(srcRoot, `messages/${c}.json`), JSON.stringify(cat)),
      ),
    ]);
    await exercise(() => import(pathToFileURL(path.join(srcRoot, 'messages.mjs')).href));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
const rejectsCatalog = (mutate, expected) =>
  withCatalogFixture(mutate, (load) => assert.rejects(load(), expected));

// 1. Message catalog schema: missing key, unexpected key, reordered placeholders allowed, invalid placeholders rejected.
await rejectsCatalog((_, cats) => {
  for (const c of Object.values(cats)) delete c.copy;
}, /Missing or invalid translation: messages\/en\.json:copy/);
await rejectsCatalog((reg) => {
  for (const l of reg.locales) delete l.ui.copyCode;
}, /Missing or invalid translation: docs\/locales\.json:en\.ui:copyCode/);
await rejectsCatalog((_, cats) => {
  for (const c of Object.values(cats)) c.copyInstruction = c.copy;
}, /Unexpected translation: messages\/en\.json:copyInstruction/);
await rejectsCatalog((reg) => {
  for (const l of reg.locales) l.ui.copy = 'Copy';
}, /Unexpected translation: docs\/locales\.json:en\.ui:copy/);
await withCatalogFixture(
  (_, cats) => {
    cats.en.studioPageRange = '{total}: {to}–{from}';
  },
  async (load) =>
    assert.equal(
      (await load()).siteMessages({ code: 'en' }).studioPageRange,
      '{total}: {to}–{from}',
    ),
);
for (const bad of ['{from}–{to}', '{from}–{to} of {total} {total}', '{from}–{to} of {total}}']) {
  await rejectsCatalog((_, cats) => {
    cats.ko.studioPageRange = bad;
  }, /Invalid placeholders in messages\/ko\.json:studioPageRange/);
}
await rejectsCatalog((_, cats) => {
  cats.ko.copied = '   ';
}, /Missing or invalid translation: messages\/ko\.json:copied/);
await rejectsCatalog((_, cats) => {
  cats.en.instruction = 'Hardcoded URL';
}, /Invalid placeholders in messages\/en\.json:instruction/);

// 2. Canonical, hreflang, x-default, and deployment siteOrigin propagation across landing, studio, and pageShell.
const localizedRoutes = (route) => [
  ['en', route],
  ['ko', `/ko${route}`],
];
const assertLocaleLinks = (
  html,
  { canonicalPath, routes, defaultPath, siteOrigin = 'https://ashfox.io' },
) => {
  const head = html.slice(0, html.indexOf('</head>'));
  const canonical = [...head.matchAll(/<link rel="canonical" href="([^"]+)">/g)].map(([, h]) => h);
  const alternates = [
    ...head.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)">/g),
  ].map(([, c, h]) => [c, h]);
  const menu = [...html.matchAll(/<a href="([^"]+)" lang="([^"]+)" data-language-link/g)].map(
    ([, h, c]) => [c, h],
  );
  const expected = routes.map(([c, r]) => [c, siteOrigin + r]);
  if (defaultPath) expected.push(['x-default', siteOrigin + defaultPath]);
  assert.deepEqual(canonical, siteOrigin ? [siteOrigin + canonicalPath] : []);
  assert.deepEqual(menu, routes);
  assert.deepEqual(alternates, expected);
};

{
  const origin = 'https://preview.example:8443';
  const guide = `${origin}/agent.md`;
  const entry = {
    domain: 'model',
    sourceHref: '/showcase/fox%20sample.ashfox?raw=1',
    outputHref: '/media/catalog/fox.glb',
  };
  const assets = { css: '/s.css', js: '/s.js', social: { landing: '/og.png' } };
  for (const locale of localeRegistry.locales) {
    const landing = renderLandingPage({
      assets,
      config: { siteOrigin: origin },
      locale,
    });
    const studio = renderAssetsPage({
      assets,
      config: { siteOrigin: origin },
      locale,
      catalog: [],
    });
    assertLocaleLinks(landing, {
      canonicalPath: locale.prefix + '/',
      routes: localizedRoutes('/'),
      defaultPath: '/',
      siteOrigin: origin,
    });
    assertLocaleLinks(studio, {
      canonicalPath: locale.prefix + '/assets/',
      routes: localizedRoutes('/assets/'),
      defaultPath: '/assets/',
      siteOrigin: origin,
    });
    const instruction = escapeHtml(
      siteMessages(locale).instruction.replace('{agentGuideUrl}', guide),
    );
    const fails = [];
    checkSetupButtons(landing, locale, fails);
    assert.deepEqual(fails, []);
    checkSetupButtons(
      landing.replace(`data-instruction="${instruction}"`, 'data-instruction="stale"'),
      locale,
      fails,
    );
    assert.match(fails[0], /every setup button must copy/);
    const bootstrap = studio.match(/data-agent-guide-url="([^"]+)"/u)?.[1];
    assert.equal(bootstrap, guide);
    const prompt = buildAgentPrompt(entry, locale.code, bootstrap);
    assert.equal(buildUseSnippets(entry, locale.code, {}, bootstrap)[0].code, prompt);
    assert.throws(() => buildAgentPrompt(entry, locale.code, undefined), TypeError);
  }
  const ko = localeRegistry.locales.find((l) => l.code === 'ko');
  const shellHtml = pageShell({
    active: 'product',
    assets,
    body: '<main></main>',
    description: 'T',
    locale: ko,
    path: '/ko/ex/',
    title: 'T',
    config: { siteOrigin: '' },
    alternatives: [{ code: 'ko', route: '/ko/ex/', label: 'ko' }],
  });
  assertLocaleLinks(shellHtml, {
    canonicalPath: '/ko/ex/',
    routes: [['ko', '/ko/ex/']],
    defaultPath: undefined,
    siteOrigin: '',
  });
}

// 3. Fail-closed translation checks: missing revision, stale hash, missing file, unknown source-code block.
const fixture = await mkdtemp(path.join(tmpdir(), 'ashfox-locales-'));
try {
  await mkdir(path.join(fixture, 'translations/ko'), { recursive: true });
  const source =
    '# Start\n\nRead [other](other.md#units).\n\n## Stable anchor\n\n```sh\nashfox --version\n```\n';
  const other = '# Other\n\n## Units\n';
  const sha = (s) => createHash('sha256').update(s).digest('hex');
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
  await writeFile(path.join(fixture, 'other.md'), other);
  await writeFile(
    path.join(fixture, 'translations/ko/README.md'),
    '# 시작\n\n[다른 문서](other.md#units)\n\n## 안정적인 앵커\n\n{{source-code:0}}\n',
  );
  await writeFile(path.join(fixture, 'translations/ko/other.md'), '# 기타\n\n## 단위\n');
  await writeFile(
    path.join(fixture, 'translations/ko/revisions.json'),
    JSON.stringify({ 'README.md': sha(source) }),
  );
  await assert.rejects(
    loadAllDocumentation(fixture),
    /Missing ko translation revision for other\.md/,
  );

  await writeFile(
    path.join(fixture, 'translations/ko/revisions.json'),
    JSON.stringify({ 'README.md': sha(source), 'other.md': sha(other) }),
  );
  const pages = await loadAllDocumentation(fixture);
  const koPage = pages.find((p) => p.route === '/ko/docs/');
  assert.ok(
    koPage.contentLanguage === 'ko' &&
      /id="stable-anchor"/.test(koPage.html) &&
      /ashfox --version/.test(koPage.html),
  );
  const renderedKo = renderDocumentationPage({
    assets: { css: '/s.css', js: '/s.js', social: { docs: '/og.png' } },
    config: { siteOrigin: 'https://ashfox.io' },
    document: koPage,
    documents: pages.filter((p) => p.locale.code === 'ko'),
  });
  assert.doesNotMatch(renderedKo, /translation-notice|noindex/);

  await writeFile(path.join(fixture, 'README.md'), source + '\nChanged.\n');
  await assert.rejects(loadAllDocumentation(fixture), /Stale ko translation for README\.md/);
  await writeFile(path.join(fixture, 'README.md'), source);
  await rm(path.join(fixture, 'translations/ko/other.md'));
  await assert.rejects(loadAllDocumentation(fixture), { code: 'ENOENT' });
  await writeFile(path.join(fixture, 'translations/ko/other.md'), '# 기타\n');
  await writeFile(path.join(fixture, 'translations/ko/README.md'), '# 시작\n\n{{source-code:99}}');
  await assert.rejects(loadAllDocumentation(fixture), /Unknown source code block/);
} finally {
  await rm(fixture, { recursive: true, force: true });
}

// 4. Built dist HTML verification across en/ko landing, studio, docs, 404, and sitemap.
const output = new URL('../dist/', import.meta.url);
const [enDocs, koDocs, enLand, koLand, enStudio, koStudio, missing, sitemap] = await Promise.all(
  [
    'docs/index.html',
    'ko/docs/index.html',
    'index.html',
    'ko/index.html',
    'assets/index.html',
    'ko/assets/index.html',
    '404.html',
    'sitemap.xml',
  ].map((f) => readFile(new URL(f, output), 'utf8')),
);
assert.match(enDocs, /<html lang="en">/);
assert.match(koDocs, /<html lang="ko">/);
assert.doesNotMatch(missing, /<link rel="alternate" hreflang=/);
assert.match(sitemap, /<loc>https:\/\/ashfox\.io\/ko\/<\/loc>/);
for (const [defaultPath, en, ko] of [
  ['/', enLand, koLand],
  ['/assets/', enStudio, koStudio],
  ['/docs/', enDocs, koDocs],
]) {
  assertLocaleLinks(en, {
    canonicalPath: defaultPath,
    routes: localizedRoutes(defaultPath),
    defaultPath,
  });
  assertLocaleLinks(ko, {
    canonicalPath: `/ko${defaultPath}`,
    routes: localizedRoutes(defaultPath),
    defaultPath,
  });
}
for (const [code, docs, landing, studio] of [
  ['en', enDocs, enLand, enStudio],
  ['ko', koDocs, koLand, koStudio],
]) {
  const msgs = siteMessages(localeRegistry.locales.find((l) => l.code === code));
  assert.ok(docs.includes(`data-copy-label="${escapeHtml(msgs.copy)}"`));
  assert.ok(studio.includes(`data-site-copy="${escapeHtml(JSON.stringify(msgs))}"`));
  assert.doesNotMatch(studio, />undefined<|\bundefined\b/);
  const order = [
    '<section class="hero" id="start"',
    'id="stage"',
    'id="how"',
    'id="engines"',
    'class="section finale"',
  ].map((m) => landing.indexOf(m));
  assert.ok(order[0] !== -1 && order.every((idx, i) => i === 0 || idx > order[i - 1]));
}
console.log('Docs & site locales verified');
