import { escapeHtml } from '@ashfox/internal-contracts';
import { siteMessages } from '../messages.mjs';
import { pageShell } from './shell.mjs';

// The brand mark with one ear knocked off: the outline shows the gap, the block lies beside it.
const missingFox = `<svg class="missing-fox" aria-hidden="true" viewBox="0 0 11 9" shape-rendering="crispEdges"><path fill="var(--fox)" d="M0 1h2v1h1v1h2V2h1v1h2v2H7v2H6v1H5v1H3V8H2V7H1V5H0ZM9 7h2v2H9Z"/><path fill="var(--fox-lit)" d="M9 7h2v.5H9Z"/><path fill="none" stroke="var(--ink3)" stroke-width=".12" stroke-dasharray=".5" d="M6.06 2.9V1.06h1.88V2.9"/><path fill="#fff" d="M1 5h2v2h2V5h2v1H6v1H5v1H3V7H2V6H1Z"/><path fill="#12202d" d="M2 4h1v1H2ZM5 4h1v1H5ZM3 7h2v1H3Z"/></svg>`;

export const renderNotFoundPage = ({ assets, config, locale }) => {
  const messages = siteMessages(locale);
  const t = (key) => escapeHtml(messages[key]);
  const routes = [
    [`${locale.prefix}/`, t('missingHome'), t('missingHomeBody')],
    [`${locale.prefix}/assets/`, t('navAssets'), t('missingAssetsBody')],
    [`${locale.prefix}/docs/`, escapeHtml(locale.ui.docs), t('missingDocsBody')],
  ];
  return pageShell({
    active: '',
    assets,
    config,
    description: messages.missingBody,
    locale,
    path: `${locale.prefix}/404.html`,
    robots: 'noindex,follow',
    title: messages.missingTitle,
    body: `
      <main id="main" class="missing-page" data-docs-search-url="${escapeHtml(assets.docsSearch[locale.code])}">
        <div>
          <h1>${t('missingTitle')}</h1>
          <p>${t('missingBody')}</p>
          <button type="button" class="docs-search-trigger" data-docs-search-open aria-haspopup="dialog" aria-controls="docs-search-dialog" aria-keyshortcuts="Control+K Meta+K">
            <span>${t('docsSearchLabel')}</span><kbd aria-hidden="true">⌘K</kbd>
          </button>
          <ul class="missing-routes">${routes
            .map(
              ([href, label, body]) =>
                `<li><a href="${href}"><strong>${label}</strong><span>${body}</span></a></li>`,
            )
            .join('')}</ul>
        </div>
        ${missingFox}
      </main>
      <dialog id="docs-search-dialog" class="docs-search-dialog" data-docs-search-dialog aria-label="${t('docsSearchLabel')}">
        <input type="search" data-docs-search-input placeholder="${t('docsSearchPlaceholder')}" autofocus>
        <div class="docs-search-results" data-docs-search-results></div>
      </dialog>
    `,
  });
};
