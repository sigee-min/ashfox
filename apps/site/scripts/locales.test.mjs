import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { escapeHtml } from '@ashfox/internal-contracts';
import { loadAllDocumentation } from '../src/docs.mjs';
import { localeRegistry } from '../src/locales.mjs';
import { siteMessages } from '../src/messages.mjs';
import { buildAgentPrompt, buildUseSnippets } from '../src/studio/snippets.js';
import { renderAssetsPage } from '../src/templates/assets.mjs';
import { renderLandingPage } from '../src/templates/landing.mjs';
import { checkSetupButtons } from './check/landing.mjs';

const withCatalogFixture = async (mutate, exercise) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ashfox-catalogs-'));
  try {
    const srcRoot = path.join(root, 'apps/site/src');
    const registry = structuredClone(localeRegistry);
    const catalogs = Object.fromEntries(
      registry.locales.map(({ code }) => [
        code,
        JSON.parse(readFileSync(new URL(`../src/messages/${code}.json`, import.meta.url), 'utf8')),
      ]),
    );
    mutate(registry, catalogs);
    await mkdir(path.join(srcRoot, 'messages'), { recursive: true });
    await symlink(
      new URL('../../../scripts/', import.meta.url),
      path.join(root, 'scripts'),
      'junction',
    );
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

// 1. Message catalog schema fails closed on missing keys, unexpected keys, and invalid placeholders.
await withCatalogFixture(
  (_, cats) => {
    for (const c of Object.values(cats)) delete c.copy;
  },
  (load) => assert.rejects(load(), /Missing or invalid translation: messages\/en\.json:copy/),
);
await withCatalogFixture(
  (_, cats) => {
    cats.ko.studioPageRange = '{from}–{to}';
  },
  (load) => assert.rejects(load(), /Invalid placeholders in messages\/ko\.json:studioPageRange/),
);
await withCatalogFixture(
  (_, cats) => {
    cats.en.extraKey = 'nope';
  },
  (load) => assert.rejects(load(), /Unexpected translation: messages\/en\.json:extraKey/),
);

// 2. Canonical, hreflang, x-default, and siteOrigin propagation across landing & studio.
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
  const expected = routes.map(([c, r]) => [c, siteOrigin + r]);
  if (defaultPath) expected.push(['x-default', siteOrigin + defaultPath]);
  assert.deepEqual(canonical, siteOrigin ? [siteOrigin + canonicalPath] : []);
  assert.deepEqual(alternates, expected);
};

{
  const origin = 'https://preview.example:8443';
  const assets = { css: '/s.css', js: '/s.js', social: { landing: '/og.png' } };
  const entry = { domain: 'model', sourceHref: '/s.ashfox', outputHref: '/media/catalog/fox.glb' };
  for (const locale of localeRegistry.locales) {
    const landing = renderLandingPage({ assets, config: { siteOrigin: origin }, locale });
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
    const fails = [];
    checkSetupButtons(landing, locale, fails);
    assert.deepEqual(fails, []);
    const copy = siteMessages(locale);
    assert.match(
      copy.instruction,
      /npm install --save-dev https:.*ashfox-cli.tgz.*npx --no-install ashfox docs agent/,
    );
    assert.ok(buildAgentPrompt(entry, copy, origin).startsWith(copy.instruction));
    assert.equal(
      buildUseSnippets(entry, copy, origin)[0].code,
      buildAgentPrompt(entry, copy, origin),
    );
  }
}

// 3. Fail-closed translation checks: missing revision, stale hash, unknown source-code block.
const fixture = await mkdtemp(path.join(tmpdir(), 'ashfox-locales-'));
try {
  await mkdir(path.join(fixture, 'translations/ko'), { recursive: true });
  const source = '# Start\n\n## Anchor\n\n```sh\nashfox --version\n```\n';
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  await writeFile(
    path.join(fixture, 'public.json'),
    JSON.stringify([
      { id: 'start', label: 'Start', pages: [{ source: 'README.md', route: '/docs/' }] },
    ]),
  );
  await writeFile(path.join(fixture, 'README.md'), source);
  await writeFile(
    path.join(fixture, 'translations/ko/README.md'),
    '# 시작\n\n## 앵커\n\n{{source-code:0}}\n',
  );
  await writeFile(path.join(fixture, 'translations/ko/revisions.json'), JSON.stringify({}));
  await assert.rejects(loadAllDocumentation(fixture), /Missing ko translation revision/);
  await writeFile(
    path.join(fixture, 'translations/ko/revisions.json'),
    JSON.stringify({ 'README.md': sha(source) }),
  );
  const koPage = (await loadAllDocumentation(fixture)).find((p) => p.route === '/ko/docs/');
  assert.ok(koPage.contentLanguage === 'ko' && /ashfox --version/.test(koPage.html));
  await writeFile(path.join(fixture, 'README.md'), source + '\nChanged.\n');
  await assert.rejects(loadAllDocumentation(fixture), /Stale ko translation/);
} finally {
  await rm(fixture, { recursive: true, force: true });
}

// 4. Built dist HTML verification across en/ko landing, studio, docs, 404, and sitemap.
const output = new URL('../dist/', import.meta.url);
const [enDocs, koDocs, enLand, koLand, enStudio, koStudio, enMissing, koMissing, sitemap] =
  await Promise.all(
    [
      'docs/index.html',
      'ko/docs/index.html',
      'index.html',
      'ko/index.html',
      'assets/index.html',
      'ko/assets/index.html',
      '404.html',
      'ko/404.html',
      'sitemap.xml',
    ].map((f) => readFile(new URL(f, output), 'utf8')),
  );
assert.match(enDocs, /<html lang="en">/);
assert.match(koDocs, /<html lang="ko">/);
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
for (const [code, docs, studio, missing] of [
  ['en', enDocs, enStudio, enMissing],
  ['ko', koDocs, koStudio, koMissing],
]) {
  const { prefix } = localeRegistry.locales.find((l) => l.code === code);
  const msgs = siteMessages({ code });
  assert.ok(missing.includes(`<html lang="${code}">`));
  assert.ok(missing.includes(`<h1>${escapeHtml(msgs.missingTitle)}</h1>`));
  assert.match(missing, /<meta name="robots" content="noindex,follow">/);
  assert.doesNotMatch(missing, /<link rel="alternate" hreflang=/);
  assert.match(missing, new RegExp(`data-docs-search-url="/static/docs-search-${code}-`));
  const main = missing.slice(missing.indexOf('<main'), missing.indexOf('</main>'));
  assert.deepEqual(
    [...main.matchAll(/<a href="([^"]+)"/g)].map(([, href]) => href),
    [`${prefix}/`, `${prefix}/assets/`, `${prefix}/docs/`],
  );
  assert.ok(docs.includes(`data-copy-label="${escapeHtml(msgs.copy)}"`));
  assert.doesNotMatch(studio, />undefined<|\bundefined\b/);
}
console.log('Docs & site locales verified');
