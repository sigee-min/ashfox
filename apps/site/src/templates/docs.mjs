import { escapeHtml } from '@ashfox/internal-contracts';
import { absoluteUrl, pageShell } from './shell.mjs';
import { siteMessages } from '../messages.mjs';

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
        `<section><h2>${escapeHtml(g.label)}</h2>${g.docs
          .map(
            (doc) =>
              `<a ${doc.route === currentRoute ? 'aria-current="page"' : ''} href="${doc.route}">${escapeHtml(doc.title)}</a>`,
          )
          .join('')}</section>`,
    )
    .join('')}</nav>`;
};

export const renderDocumentationPage = ({ assets, config, document, documents }) => {
  const { locale } = document;
  const t = locale.ui;
  const messages = siteMessages(locale);
  const home = `${locale.prefix}/docs/`;
  const navigation = docsNavigation(documents, document.route, t);
  const tocLinks = document.toc
    .map(
      (item) =>
        `<a class="toc-level-${item.level}" href="#${item.id}">${escapeHtml(item.text)}</a>`,
    )
    .join('');
  const studioCallout = document.studioDomain
    ? `<a class="section-link" href="${locale.prefix}/assets/?domain=${document.studioDomain}">${escapeHtml(messages.studioBrowseDomain)} →</a>`
    : '';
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
        <details class="docs-mobile-nav"><summary>${escapeHtml(t.browse)} ⌄</summary><div>${navigation}</div></details>
      </div>
      <article class="doc-article" data-doc-article>
        <div class="doc-breadcrumb"><a href="${home}">${escapeHtml(t.docs)}</a><span>/</span><span>${escapeHtml(document.sectionLabel)}</span>${studioCallout}</div>
        ${tocLinks ? `<details class="doc-mobile-toc"><summary>${escapeHtml(t.onThisPage)}</summary><nav aria-label="${escapeHtml(t.sections)}">${tocLinks}</nav></details>` : ''}
        <div lang="${document.contentLanguage}" data-copy-label="${escapeHtml(messages.copy)}" data-copied-label="${escapeHtml(messages.copied)}" data-copy-code-label="${escapeHtml(t.copyCode)}" data-copy-failed-label="${escapeHtml(t.copyFailed)}">${document.html}</div>
        <nav class="doc-pagination" aria-label="${escapeHtml(t.continue)}">${pagination}</nav>
        <div class="doc-end"><span>${escapeHtml(t.ready)}</span><a href="${locale.prefix}/#start">${escapeHtml(t.instructions)} →</a></div>
      </article>
      ${tocLinks ? `<nav class="page-toc" aria-label="${escapeHtml(t.onThisPage)}"><p>${escapeHtml(t.onThisPage)}</p>${tocLinks}</nav>` : ''}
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
