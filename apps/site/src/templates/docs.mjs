import { escapeHtml } from '@ashfox/internal-contracts';
import { absoluteUrl, pageShell } from './shell.mjs';
import { siteMessages } from '../messages.mjs';
import { ARTICLE_ASSETS } from '../studio/guides.js';
import { previewHref, PREVIEW_SIZES } from '../studio/previews.js';
import catalog from '../../../../scripts/landing/catalog.js';

/** From this many headings on, a page also gets a field that finds its sections. */
const LONG_PAGE = 20;

const docsNavigation = (documents, currentRoute, t) => {
  const groups = new Map();
  for (const doc of documents) {
    let group = groups.get(doc.section);
    if (!group) groups.set(doc.section, (group = { label: doc.sectionLabel, docs: [] }));
    group.docs.push(doc);
  }
  return `<nav class="docs-nav" aria-label="${escapeHtml(t.documentation)}">${[...groups.values()]
    .map(
      (g) =>
        `<section><p>${escapeHtml(g.label)}</p>${g.docs
          .map(
            (doc) =>
              `<a ${doc.route === currentRoute ? 'aria-current="page"' : ''} href="${doc.route}">${escapeHtml(doc.title)}</a>`,
          )
          .join('')}</section>`,
    )
    .join('')}</nav>`;
};

/** The published picture of an asset: its still, the sprite itself, or its waveform. */
const assetPicture = ({ id, sourcePath }) => {
  const file = `/media/catalog/${id.replaceAll('_', '-')}`;
  if (sourcePath.includes('/sprites/'))
    return { src: `${file}.png`, size: [128, 128], kind: 'pixel' };
  if (sourcePath.includes('/sounds/'))
    return { src: `${file}.svg`, size: [480, 160], kind: 'wave' };
  return { src: previewHref({ sourcePath }, 'poster'), size: PREVIEW_SIZES.poster, kind: '3d' };
};

const renderAsset = ({ originalRoute, studioDomain, locale }, messages) => {
  const id = ARTICLE_ASSETS[originalRoute.replace(/^\/docs\/|\/$/gu, '')];
  if (!id) return '';
  const entry = catalog.ASSET_CATALOG.find((item) => item.id === id);
  const { src, size, kind } = assetPicture(entry);
  const assets = `${locale.prefix}/assets/`;
  const more = studioDomain
    ? `<a class="section-link" href="${assets}?domain=${studioDomain}">${escapeHtml(messages.studioBrowseDomain)}</a>`
    : '';
  return `<div class="doc-asset"><img data-preview="${kind}" src="${src}" width="${size[0]}" height="${size[1]}" alt="">
          <div><strong>${escapeHtml(entry.name[locale.code])}</strong><p>${escapeHtml(entry.summary[locale.code])}</p>
          <a class="doc-asset-open" href="${assets}?asset=${id}">${escapeHtml(messages.docsOpenAsset)}</a>${more}</div></div>`;
};

/** The picture stands under the title and the first paragraph, before the first section. */
const withAsset = (html, asset) =>
  asset ? html.replace(/<\/h1>\s*<p>[\s\S]*?<\/p>/u, (lead) => lead + asset) : html;

const renderToc = (toc, messages) => {
  const find =
    toc.length >= LONG_PAGE
      ? `<div class="toc-find"><input type="search" data-toc-find placeholder="${escapeHtml(messages.docsFind)}" aria-label="${escapeHtml(messages.docsFind)}"><span role="status" data-toc-count></span></div>`
      : '';
  return (
    find +
    toc
      .map(
        (item) =>
          `<a class="toc-level-${item.level}" href="#${item.id}">${escapeHtml(item.text)}</a>`,
      )
      .join('')
  );
};

export const renderDocumentationPage = ({ assets, config, document, documents }) => {
  const { locale } = document;
  const t = locale.ui;
  const messages = siteMessages(locale);
  const home = `${locale.prefix}/docs/`;
  const navigation = docsNavigation(documents, document.route, t);
  const toc = document.toc.length ? renderToc(document.toc, messages) : '';
  const index = documents.findIndex((page) => page.route === document.route);
  const pagination = [
    [documents[index - 1], t.previous],
    [documents[index + 1], t.next],
  ]
    .filter(([page]) => page)
    .map(
      ([page, label]) =>
        `<a href="${escapeHtml(page.route)}"><span>${escapeHtml(label)}</span><strong>${escapeHtml(page.title)}</strong></a>`,
    )
    .join('');
  const searchSrc = assets.docsSearch?.[locale.code] || assets.docsSearch?.en || '';
  const body = `
    <main id="main" class="docs-shell" data-docs-search-url="${escapeHtml(searchSrc)}">
      <div class="docs-navigation">
        <button type="button" class="docs-search-trigger" data-docs-search-open aria-haspopup="dialog" aria-controls="docs-search-dialog" aria-keyshortcuts="Control+K Meta+K">
          <span>${escapeHtml(messages.docsSearchLabel)}</span><kbd aria-hidden="true">⌘K</kbd>
        </button>
        <aside class="docs-sidebar">${navigation}</aside>
        <details class="docs-mobile-nav"><summary>${escapeHtml(t.browse)}</summary><div>${navigation}</div></details>
      </div>
      <article class="doc-article" data-doc-article>
        <div class="doc-breadcrumb"><a href="${home}">${escapeHtml(t.docs)}</a><span aria-hidden="true">/</span><span>${escapeHtml(document.sectionLabel)}</span></div>
        ${toc ? `<details class="doc-mobile-toc"><summary>${escapeHtml(t.onThisPage)}</summary><nav aria-label="${escapeHtml(t.sections)}" data-toc>${toc}</nav></details>` : ''}
        <div lang="${document.contentLanguage}" data-copy-label="${escapeHtml(messages.copy)}" data-copied-label="${escapeHtml(messages.copied)}" data-copy-code-label="${escapeHtml(t.copyCode)}" data-copy-failed-label="${escapeHtml(t.copyFailed)}">${withAsset(document.html, renderAsset(document, messages))}</div>
        <nav class="doc-pagination" aria-label="${escapeHtml(t.continue)}">${pagination}</nav>
        <div class="doc-end"><span>${escapeHtml(t.ready)}</span><a href="${locale.prefix}/#start">${escapeHtml(t.instructions)} →</a></div>
      </article>
      ${toc ? `<nav class="page-toc" aria-label="${escapeHtml(t.onThisPage)}" data-toc><p>${escapeHtml(t.onThisPage)}</p>${toc}</nav>` : ''}
    </main>
    <dialog id="docs-search-dialog" class="docs-search-dialog" data-docs-search-dialog aria-label="${escapeHtml(messages.docsSearchLabel)}">
      <input type="search" data-docs-search-input placeholder="${escapeHtml(messages.docsSearchPlaceholder)}" autofocus>
      <div class="docs-search-results" data-docs-search-results></div>
    </dialog>`;
  return pageShell({
    active: 'docs',
    locale,
    alternatives: document.alternatives ?? [],
    canonicalPath: document.route,
    assets,
    body,
    config,
    description: document.description,
    path: document.route,
    structuredData: {
      '@context': 'https://schema.org',
      '@type': 'TechArticle',
      headline: document.title,
      inLanguage: document.contentLanguage,
      description: document.description,
      url: absoluteUrl(config.siteOrigin, document.route),
      isPartOf: {
        '@type': 'WebSite',
        name: 'Ashfox Docs',
        url: absoluteUrl(config.siteOrigin, home),
      },
      publisher: {
        '@type': 'Organization',
        name: 'Ashfox',
        url: absoluteUrl(config.siteOrigin, '/'),
      },
    },
    title: document.title,
  });
};
