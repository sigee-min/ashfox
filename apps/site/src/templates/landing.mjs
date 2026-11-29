import { defaultLocale, localeRegistry } from '../locales.mjs';
import { siteMessages } from '../messages.mjs';
import {
  buildCatalogVersionMap,
  CLI_QUICKSTART_COMMANDS,
  computeCatalogCounts,
} from './landingData.mjs';
import {
  renderAuditPipelineSection,
  renderComparisonSection,
  renderDomainsSection,
  renderEnginesSection,
  renderFrontierShowcase,
  renderLiveDiffStage,
} from './landingSections.mjs';
import { absoluteUrl, escapeHtml, githubUrl, pageShell } from './shell.mjs';

const renderQuickStart = (t, config, locale) => {
  const installCmd = `npm install --save-dev ${config?.stable?.cli || 'https://github.com/sigee-min/ashfox/releases/download/v2.0.1/ashfox-cli.tgz'}`;
  const commands = [installCmd, ...CLI_QUICKSTART_COMMANDS];
  const cliBlock = commands.join('\n');
  const cliLines = commands.map((cmd) => `<span><i>$</i> ${escapeHtml(cmd)}</span>`).join('\n');
  return `
  <div class="hero-start" id="quick-start">
    <div class="quickstart-tabs-row">
      <div class="segmented-strip" role="tablist" aria-label="Quick start mode" data-quickstart-tabs>
        <button type="button" role="tab" data-quickstart-tab="cli" aria-controls="qs-panel-cli" aria-selected="true" aria-pressed="true">${t('qsTabCli')}</button>
        <button type="button" role="tab" data-quickstart-tab="agent" aria-controls="qs-panel-agent" aria-selected="false" aria-pressed="false">${t('qsTabAgent')}</button>
      </div>
    </div>
    <div class="qs-panel" id="qs-panel-cli" role="tabpanel" data-quickstart-panel="cli">
      <div class="cli-terminal">
        <div class="cli-terminal-head">
          <span>${t('qsCliLabel')} · <a class="section-link" href="${locale.prefix}/docs/guides/install/">${t('qsInstallGuide')} ↗</a></span>
          <button type="button" class="button button-primary cli-copy-btn" data-copy-cli data-cli-commands="${escapeHtml(cliBlock)}">
            <span data-cli-copy-state data-default-state="${t('qsCopyCli')}" data-copied-state="${t('copied')}">${t('qsCopyCli')}</span>
          </button>
        </div>
        <pre class="cli-terminal-code" tabindex="0"><code>${cliLines}</code></pre>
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
      <p data-copy-feedback data-default-feedback="${t('pasteInstruction')}" role="status">${t('pasteInstruction')}</p>
    </div>
    <div class="hero-engine-strip" aria-label="Supported game engines">
      <a href="#engines">${t('qsEngineStrip')}</a>
    </div>
    <noscript><p>${t('javascriptRequired')}</p></noscript>
  </div>`;
};

const renderHero = (t, config, locale) => `
  <section class="world-hero" id="examples" aria-label="${t('pageTitle')}">
    <div class="hero-copy">
      <div class="hero-glow" aria-hidden="true"></div>
      <div class="hero-title-group">
        <span class="hero-eyebrow">${t('heroEyebrow')}</span>
        <h1>Assets<br><span>as Code.</span></h1>
        <p class="hero-subtitle">${t('heroSubtitle')}</p>
      </div>
      ${renderQuickStart(t, config, locale)}
    </div>
    <a class="hero-scroll-cue" href="#stage" aria-label="${t('exploreGriffin')}">
      <span class="scroll-line" aria-hidden="true"></span>
    </a>
  </section>`;

const renderFinale = (t, locale) => `
  <section class="landing-finale" aria-labelledby="finale-title" data-reveal>
    <h2 id="finale-title">${t('finaleShortTitle')}</h2>
    <div class="finale-actions">
      <a class="button button-primary" href="#quick-start">${t('getStarted')}</a>
      <a class="section-link" href="${locale.prefix}/docs/">${escapeHtml(locale.ui.documentation)} →</a>
    </div>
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
    ${renderHero(t, config, locale)}
    ${renderEnginesSection(t, locale)}
    ${renderDomainsSection(t, counts, locale)}
    ${renderComparisonSection(t)}
    ${renderAuditPipelineSection(t, locale)}
    ${renderLiveDiffStage(t, locale, assets, griffin, catalogVersionMap, catalogHref)}
    ${renderFrontierShowcase(t, messages, counts, locale, showcase, catalogHref)}
    ${renderFinale(t, locale)}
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
        messages.enginesTitle,
        messages.domainsTitle,
        messages.comparisonTitle,
        messages.workflowShortTitle,
        messages.diffStageTitle,
        messages.builtShowcaseTitle,
      ],
    },
  });
};
