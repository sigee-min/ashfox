import { defaultLocale, localeRegistry } from '../locales.mjs';
import { siteMessages } from '../messages.mjs';
import { buildCatalogVersionMap, computeCatalogCounts } from './landingData.mjs';
import {
  renderAuditProofSection,
  renderDomainsSection,
  renderEnginesSection,
  renderLiveDiffStage,
} from './landingSections.mjs';
import { absoluteUrl, escapeHtml, githubUrl, pageShell } from './shell.mjs';

const renderQuickStart = (t) => `
  <div class="hero-start" id="quick-start">
    <div class="prompt-bar">
      <span class="prompt-chevron" aria-hidden="true">›</span>
      <pre class="prompt-code" tabindex="0"><code>${t('instruction')}</code></pre>
      <button type="button" class="button button-primary prompt-copy-btn" data-copy-agent-instruction data-instruction="${t('instruction')}">
        <span data-copy-state data-default-state="${t('copyInstruction')}" data-copied-state="${t('copied')}">${t('copyInstruction')}</span>
      </button>
    </div>
    <p class="qs-feedback" data-copy-feedback data-default-feedback="${t('pasteInstruction')}" role="status">${t('pasteInstruction')}</p>
    <noscript><p class="qs-feedback">${t('javascriptRequired')}</p></noscript>
  </div>`;

const renderHero = (t) => `
  <section class="world-hero" id="examples" aria-label="${t('pageTitle')}">
    <div class="hero-atmosphere" aria-hidden="true">
      <div class="hero-grid-plane"></div>
      <div class="hero-ambient-silver"></div>
      <div class="hero-ambient-copper"></div>
      <canvas class="hero-voxel-canvas" aria-hidden="true"></canvas>
      <div class="hero-pointer-light" data-hero-light></div>
    </div>
    <div class="hero-copy">
      <div class="hero-title-group">
        <h1>${t('heroTitle')}</h1>
        <p class="hero-subtitle">${t('heroSubtitle')}</p>
      </div>
      ${renderQuickStart(t)}
    </div>
  </section>`;

const renderLiveDiffSection = (t, locale, assets, griffin, catalogVersionMap, catalogHref) => `
  <section class="landing-section diff-stage-section" aria-label="${t('diffStageTitle')}">
    ${renderLiveDiffStage(t, locale, assets, griffin, catalogVersionMap, catalogHref)}
  </section>`;

const renderFinale = (t) => `
  <section class="landing-finale" aria-labelledby="finale-title" data-reveal>
    <h2 id="finale-title">${t('finaleShortTitle')}</h2>
    <a class="button button-primary" href="#quick-start">${t('getStarted')}</a>
  </section>`;

export const renderLandingPage = ({
  assets,
  catalog = [],
  config,
  showcase,
  locale = defaultLocale,
}) => {
  const messages = siteMessages(locale);
  const t = (key) => escapeHtml(messages[key]);
  const counts = computeCatalogCounts(catalog);
  const catalogVersionMap = buildCatalogVersionMap(catalog);
  const catalogHref = (pathname) => catalogVersionMap[pathname] || pathname;
  const alternatives = localeRegistry.locales.map((option) => ({
    ...option,
    route: `${option.prefix}/`,
  }));
  const griffin =
    showcase.entries.find((entry) => entry.entryName === 'griffin_boss') || showcase.entries[0];
  const body = `
  <main id="main" class="world-landing">
    ${renderHero(t)}
    ${renderLiveDiffSection(t, locale, assets, griffin, catalogVersionMap, catalogHref)}
    ${renderDomainsSection(t, messages, counts, locale, showcase, catalogHref)}
    ${renderEnginesSection(t, locale)}
    ${renderAuditProofSection(t, locale)}
    ${renderFinale(t)}
  </main><script defer src="${assets.viewerJs}"></script>`;
  return pageShell({
    active: 'product',
    assets,
    body,
    config,
    description: messages.summary,
    path: `${locale.prefix}/`,
    title: messages.pageTitle,
    locale,
    alternatives,
    headLinks:
      alternatives
        .map(
          (option) =>
            `<link rel="alternate" hreflang="${option.code}" href="${absoluteUrl(config.siteOrigin, option.route)}">`,
        )
        .join('') +
      `<link rel="alternate" hreflang="x-default" href="${absoluteUrl(config.siteOrigin, '/')}">`,
    structuredData: {
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      name: 'ashfox',
      url: absoluteUrl(config.siteOrigin, `${locale.prefix}/`),
      inLanguage: locale.code,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Windows, macOS, Linux',
      description: messages.summary,
      license: `${githubUrl}/blob/main/LICENSE`,
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      featureList: [
        messages.pageTitle,
        messages.heroSubtitle,
        messages.domainsTitle,
        messages.enginesTitle,
        messages.workflowShortTitle,
        messages.diffStageTitle,
      ],
    },
  });
};
