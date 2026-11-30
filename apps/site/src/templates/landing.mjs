import { defaultLocale, localeRegistry } from '../locales.mjs';
import { siteMessages } from '../messages.mjs';
import {
  buildCatalogVersionMap,
  CLI_QUICKSTART_COMMANDS,
  computeCatalogCounts,
} from './landingData.mjs';
import {
  renderAuditProofSection,
  renderDomainsSection,
  renderEnginesSection,
  renderLiveDiffStage,
} from './landingSections.mjs';
import { absoluteUrl, escapeHtml, githubUrl, pageShell } from './shell.mjs';

const renderQuickStart = (t, config, locale) => {
  const installCmd = `npm install --save-dev ${config?.stable?.cli || 'https://github.com/sigee-min/ashfox/releases/download/v2.0.1/ashfox-cli.tgz'}`;
  const commands = [installCmd, ...CLI_QUICKSTART_COMMANDS];
  const cliBlock = commands.join('\n');
  const cliInline = CLI_QUICKSTART_COMMANDS.join(' && ');
  return `
  <div class="hero-start" id="quick-start">
    <div class="quickstart-controls">
      <div class="segmented-strip" role="tablist" aria-label="Quick start mode" data-quickstart-tabs>
        <button type="button" role="tab" data-quickstart-tab="cli" aria-controls="qs-panel-cli" aria-selected="true" aria-pressed="true">${t('qsTabCli')}</button>
        <button type="button" role="tab" data-quickstart-tab="agent" aria-controls="qs-panel-agent" aria-selected="false" aria-pressed="false">${t('qsTabAgent')}</button>
      </div>
      <a class="section-link" href="${locale.prefix}/docs/guides/install/">${t('qsInstallGuide')} →</a>
    </div>
    <div class="qs-panel" id="qs-panel-cli" role="tabpanel" data-quickstart-panel="cli">
      <div class="prompt-bar cli-bar">
        <span class="prompt-chevron" aria-hidden="true">$</span>
        <pre class="cli-inline-code" tabindex="0"><code>${escapeHtml(cliInline)}</code></pre>
        <button type="button" class="button button-primary prompt-copy-btn" data-copy-cli data-cli-commands="${escapeHtml(cliBlock)}">
          <span data-cli-copy-state data-default-state="${t('qsCopyCli')}" data-copied-state="${t('copied')}">${t('qsCopyCli')}</span>
        </button>
      </div>
      <p class="qs-feedback" data-cli-copy-feedback data-default-feedback="${t('qsCliHint')}" data-success-feedback="${t('qsCliSuccess')}" data-error-feedback="${t('copyFailed')}" role="status">${t('qsCliHint')}</p>
    </div>
    <div class="qs-panel" id="qs-panel-agent" role="tabpanel" data-quickstart-panel="agent" hidden>
      <div class="prompt-bar">
        <span class="prompt-chevron" aria-hidden="true">›</span>
        <pre class="prompt-code" tabindex="0"><code>${t('instruction')}</code></pre>
        <button type="button" class="button button-primary prompt-copy-btn" data-copy-agent-instruction data-instruction="${t('instruction')}">
          <span data-copy-state data-default-state="${t('copyInstruction')}" data-copied-state="${t('copied')}">${t('copyInstruction')}</span>
        </button>
      </div>
      <p class="qs-feedback" data-copy-feedback data-default-feedback="${t('pasteInstruction')}" role="status">${t('pasteInstruction')}</p>
    </div>
    <noscript><p class="qs-feedback">${t('javascriptRequired')}</p></noscript>
  </div>`;
};

const renderHero = (t, config, locale, assets, griffin, catalogVersionMap, catalogHref) => `
  <section class="world-hero" id="examples" aria-label="${t('pageTitle')}">
    <div class="hero-copy">
      <div class="hero-title-group">
        <h1>${t('heroTitle')}</h1>
        <p class="hero-subtitle">${t('heroSubtitle')}</p>
      </div>
      ${renderQuickStart(t, config, locale)}
    </div>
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
    ${renderHero(t, config, locale, assets, griffin, catalogVersionMap, catalogHref)}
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
