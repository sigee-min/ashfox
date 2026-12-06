import { escapeHtml } from '@ashfox/internal-contracts';
import { readFileSync } from 'node:fs';
import { defaultLocale, localeRegistry } from '../locales.mjs';
import { siteMessages } from '../messages.mjs';
import { highlightAshfox } from '../studio/highlight.js';
import {
  ENGINE_TARGETS,
  HERO_WORLD,
  HOW_STEPS,
  STAGE_ITEMS,
  STAGE_LABEL_KEYS,
} from './landingData.mjs';
import { absoluteUrl, githubUrl, pageShell } from './shell.mjs';

const repoRoot = new URL('../../../../', import.meta.url);
const readSource = (sourcePath) => readFileSync(new URL(sourcePath, repoRoot), 'utf8').trimEnd();
const assetHref = (locale, entry) =>
  `${locale.prefix}/assets/?asset=${encodeURIComponent(entry.id)}`;

const renderPromptBar = (t) => `
  <div class="prompt">
    <div class="prompt-bar">
      <code class="prompt-text">${t('instruction')}</code>
      <button type="button" class="button button-primary prompt-copy" data-copy-agent-instruction data-instruction="${t('instruction')}">
        <span data-copy-state data-default-state="${t('copyInstruction')}" data-copied-state="${t('copied')}">${t('copyInstruction')}</span>
      </button>
    </div>
    <p class="prompt-hint" data-copy-feedback data-default-feedback="${t('pasteInstruction')}" role="status">${t('pasteInstruction')}</p>
  </div>`;

const structuresAttr = (entry) =>
  entry?.structures
    ? ` data-world-structures="${escapeHtml(JSON.stringify(entry.structures))}"`
    : '';

const renderHero = (t, locale, assets, world) => `
  <section class="hero" id="start" aria-labelledby="hero-title">
    <div class="hero-world" data-hero-world data-world-src="${escapeHtml(assets.worldWindows?.[HERO_WORLD.id] || '')}"${structuresAttr(world)} aria-hidden="true"></div>
    <div class="hero-shade" aria-hidden="true"></div>
    <div class="hero-inner">
      <h1 id="hero-title">${t('heroTitle')}</h1>
      <p class="hero-lede">${t('heroSubtitle')}</p>
      ${renderPromptBar(t)}
      <a class="hero-browse" href="${locale.prefix}/assets/">${t('heroBrowse')} <span aria-hidden="true">→</span></a>
    </div>
    ${
      world
        ? `<a class="hero-caption" href="${assetHref(locale, world)}">${escapeHtml(world.name?.[locale.code] || world.name?.en || world.id)} ↗</a>`
        : ''
    }
  </section>`;

const renderSpriteGallery = (t, item, byId) => {
  const sprites = item.gallery.map((id) => byId.get(id)).filter((entry) => entry?.outputHref);
  return `<ul class="stage-sprites">
        ${sprites
          .map(
            (entry, index) =>
              `<li${index === 0 ? ' class="is-source"' : ''}><img src="${escapeHtml(entry.outputHref)}" alt="${escapeHtml(entry.name?.en || entry.id)}" width="96" height="96" loading="lazy" decoding="async"></li>`,
          )
          .join('')}
      </ul>`;
};

// Posters render client-side from the compiled output, so scenes not holding the live view still
// show the real asset.
const posterThumbAttrs = (entry) => {
  const peak =
    entry.peakTimeSec !== undefined
      ? ` data-thumb-peak="${escapeHtml(String(entry.peakTimeSec))}"`
      : '';
  const vista =
    entry.domain === 'world' && entry.meta?.vista
      ? ` data-thumb-vista="${escapeHtml(JSON.stringify(entry.meta.vista))}"`
      : '';
  return ` data-thumb-src="${escapeHtml(entry.outputHref)}" data-thumb-domain="${escapeHtml(entry.domain)}"${peak}${vista}`;
};

const renderOutput = (ctx, item, entry) => {
  const { t, assets, byId } = ctx;
  if (item.view === 'image') return renderSpriteGallery(t, item, byId);
  if (item.view === 'audio') {
    return `<div class="stage-sound">
        <img class="stage-wave" src="${escapeHtml(entry.thumbHref)}" alt="${t(item.alt)}" loading="lazy" decoding="async">
        <button type="button" class="button button-ghost stage-play" data-stage-audio="${escapeHtml(entry.outputHref)}" data-play-label="${t('playSound')}" data-pause-label="${t('pauseSound')}" aria-pressed="false">${t('playSound')}</button>
      </div>`;
  }
  const src = item.domain === 'world' ? assets.worldWindows?.[entry.id] : entry.outputHref;
  const attrs = [
    `data-stage-model="${escapeHtml(src || entry.outputHref)}"`,
    `data-stage-domain="${escapeHtml(item.mountDomain || entry.domain)}"`,
    item.motion ? `data-stage-motion="${escapeHtml(item.motion)}"` : '',
  ].join(' ');
  const section = item.section
    ? `<div class="scene-toggle" role="group" aria-label="${t('stageView')}">
          <button type="button" aria-pressed="true" data-stage-section="exterior">${t('stageExterior')}</button>
          <button type="button" aria-pressed="false" data-stage-section="interior">${t('stageInterior')}</button>
        </div>`
    : '';
  return `<div class="stage-3d" ${attrs}${item.domain === 'world' ? structuresAttr(entry) : ''}>
        <img class="stage-poster" src="${escapeHtml(entry.thumbHref)}" alt="${escapeHtml(entry.name?.en || entry.id)}" decoding="async"${posterThumbAttrs(entry)}>
        <div class="scene-loading" aria-hidden="true">
          <span class="scene-spinner"></span>
          <span class="scene-progress" data-scene-progress></span>
          <span class="mono-label" data-scene-status data-loading="${t('sceneLoading')}" data-building="${t('sceneBuilding')}">${t('sceneQueued')}</span>
        </div>
      </div>${section}`;
};

const renderScene = (ctx, item, entry) => {
  const { t, locale, messages } = ctx;
  const [domainKey, requestKey] = STAGE_LABEL_KEYS[item.domain];
  const name = entry.name?.[locale.code] || entry.name?.en || entry.id;
  const specs = entry.specs?.[locale.code] || entry.specs?.en || '';
  const source = readSource(entry.sourcePath);
  const lines = messages.sceneLines.replace('{count}', String(source.split('\n').length));
  return `
    <article class="scene" id="scene-${item.domain}" data-scene="${item.domain}" aria-labelledby="scene-${item.domain}-request">
      <div class="scene-brief">
        <span class="scene-kicker">${t(domainKey)}</span>
        <p class="scene-request" id="scene-${item.domain}-request"><span class="scene-caret" aria-hidden="true">›</span> <span data-scene-typed>${t(requestKey)}</span></p>
        <div class="scene-source">
          <div class="scene-bar">
            <span class="mono-label">${escapeHtml(entry.sourcePath.split('/').pop())} · ${escapeHtml(lines)}</span>
            <a class="mono-label" href="${githubUrl}/blob/main/${escapeHtml(entry.sourcePath)}">${t('stageFullSource')} ↗</a>
          </div>
          <pre class="scene-code" tabindex="0" aria-label="${t('stageSource')}: ${escapeHtml(name)}"><code>${highlightAshfox(source)}</code></pre>
        </div>
      </div>
      <figure class="scene-output">
        <div class="scene-view">${renderOutput(ctx, item, entry)}</div>
        <figcaption class="scene-caption">
          <span class="mono-label"><strong>${escapeHtml(name)}</strong> · ${escapeHtml(specs)}</span>
          <a class="mono-label" href="${assetHref(locale, entry)}">${t('stageOpen')} →</a>
        </figcaption>
      </figure>
    </article>`;
};

const renderStage = (ctx, stageEntries) => {
  const { t } = ctx;
  return `
  <section class="section" id="stage" aria-labelledby="stage-title">
    <header class="section-head">
      <h2 id="stage-title">${t('stageTitle')}</h2>
      <p>${t('stageSubtitle')}</p>
    </header>
    <div class="scenes" data-stage>
      ${stageEntries.map(({ item, entry }) => renderScene(ctx, item, entry)).join('')}
    </div>
  </section>`;
};

const renderHow = (t, messages, stdCount) => `
  <section class="section" id="how" aria-labelledby="how-title">
    <header class="section-head">
      <h2 id="how-title">${t('howTitle')}</h2>
    </header>
    <ol class="how-steps">
      ${HOW_STEPS.map(
        (step) => `
      <li class="how-step">
        <h3>${t(step.title)}</h3>
        <p>${escapeHtml(messages[step.body].replace('{stdCount}', String(stdCount)))}</p>
        <code class="how-command"><span aria-hidden="true">$ </span>${escapeHtml(step.command)}</code>
      </li>`,
      ).join('')}
    </ol>
  </section>`;

const renderEngines = (t, locale) => `
  <section class="section" id="engines" aria-labelledby="engines-title">
    <header class="section-head">
      <h2 id="engines-title">${t('enginesTitle')}</h2>
    </header>
    <ul class="engine-row">
      ${ENGINE_TARGETS.map(
        (engine) => `
      <li><a href="${locale.prefix}${engine.docPath}"><strong>${escapeHtml(engine.label)}</strong><code>${escapeHtml(engine.flag)}</code></a></li>`,
      ).join('')}
    </ul>
  </section>`;

const renderFinale = (t, locale) => `
  <section class="section finale" aria-labelledby="finale-title">
    <h2 id="finale-title">${t('finaleTitle')}</h2>
    ${renderPromptBar(t)}
    <a class="hero-browse" href="${locale.prefix}/docs/">${t('finaleDocs')} <span aria-hidden="true">→</span></a>
  </section>`;

export const renderLandingPage = ({
  assets,
  catalog = [],
  config,
  locale = defaultLocale,
  stdlib,
}) => {
  const messages = siteMessages(locale);
  const t = (key) => escapeHtml(messages[key]);
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const stageEntries = STAGE_ITEMS.map((item) => ({ item, entry: byId.get(item.id) })).filter(
    ({ entry }) => entry?.outputHref && entry.sourcePath,
  );
  const world = byId.get(HERO_WORLD.id);
  const alternatives = localeRegistry.locales.map((option) => ({
    ...option,
    route: `${option.prefix}/`,
  }));
  const body = `
  <main id="main" class="landing">
    ${renderHero(t, locale, assets, world)}
    ${renderStage({ t, locale, assets, byId, messages }, stageEntries)}
    ${renderHow(t, messages, stdlib?.total ?? 0)}
    ${renderEngines(t, locale)}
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
      name: 'Ashfox',
      url: absoluteUrl(config.siteOrigin, `${locale.prefix}/`),
      inLanguage: locale.code,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Windows, macOS, Linux',
      description: messages.summary,
      license: `${githubUrl}/blob/main/LICENSE`,
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      featureList: [
        messages.heroSubtitle,
        messages.stageTitle,
        messages.howTitle,
        messages.enginesTitle,
      ],
    },
  });
};
