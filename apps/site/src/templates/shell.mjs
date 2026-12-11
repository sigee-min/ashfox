import { escapeHtml } from '@ashfox/internal-contracts';
import { siteMessages } from '../messages.mjs';
import { defaultLocale, localeRegistry } from '../locales.mjs';

export const absoluteUrl = (origin, pathname) =>
  origin ? new URL(pathname, origin).toString() : pathname;

export const agentGuidePath = '/agent.md';
export const agentGuideUrl = (config) => absoluteUrl(config.siteOrigin, agentGuidePath);

export const githubUrl = 'https://github.com/sigee-min/ashfox';

const structuredDataScript = (value) =>
  value
    ? `<script type="application/ld+json">${JSON.stringify(value).replaceAll('<', '\\u003c')}</script>`
    : '';

const brand = (locale, messages) =>
  `<a class="brand" href="${locale.prefix}/" aria-label="${escapeHtml(messages.home)}"><img src="/brand/ashfox-mark.svg" alt="" width="22" height="22"><span>ashfox</span></a>`;

// Two-prong plug: "connect your agent".
const plugIcon = `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0V7ZM12 17v5"/></svg>`;
const githubIcon = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 1C5.65 1 .5 6.2.5 12.6c0 5.1 3.3 9.5 7.9 11 .6.1.8-.3.8-.6v-2c-3.2.7-3.9-1.6-3.9-1.6-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.7 1.3 3.4 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.8 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.8.1 3.1.7.8 1.2 1.9 1.2 3.1 0 4.5-2.7 5.5-5.3 5.8.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6 4.6-1.5 7.9-5.9 7.9-11C23.5 6.2 18.35 1 12 1Z"/></svg>`;

// Nonlocalized pages offer home-page navigation, not SEO alternate routes.
const languageMenu = (
  locale,
  alternatives = localeRegistry.locales.map((option) => ({
    ...option,
    route: `${option.prefix}/`,
  })),
) => `
        <details class="language-menu" data-language-menu>
          <summary aria-label="${escapeHtml(locale.ui.language)}: ${escapeHtml(locale.label)}">${escapeHtml(locale.code.toUpperCase())}</summary>
          <nav aria-label="${escapeHtml(locale.ui.language)}">
            ${alternatives
              .map(
                (option) =>
                  `<a href="${option.route}" lang="${option.code}" data-language-link ${option.code === locale.code ? 'aria-current="true"' : ''}>${escapeHtml(option.label)}${option.code === locale.code ? '<span aria-hidden="true">✓</span>' : ''}</a>`,
              )
              .join('')}
          </nav>
        </details>`;

const siteHeader = ({ active, locale, alternatives, messages }) => `
  <header class="site-header">
    <div class="header-inner">
      ${brand(locale, messages)}
      <nav class="primary-nav" aria-label="${escapeHtml(locale.ui.navigation)}">
        <a ${active === 'assets' ? 'aria-current="page"' : ''} href="${locale.prefix}/assets/">${escapeHtml(messages.navAssets)}</a>
        <a ${active === 'docs' ? 'aria-current="page"' : ''} href="${locale.prefix}/docs/">${escapeHtml(locale.ui.docs)}</a>
      </nav>
      <div class="header-actions">
        <a class="header-icon" href="${githubUrl}" aria-label="GitHub">${githubIcon}</a>${languageMenu(locale, alternatives)}
        <a class="button button-primary header-setup" href="${locale.prefix}/#start" aria-label="${escapeHtml(messages.navSetupLabel)}" title="${escapeHtml(messages.navSetupLabel)}">${plugIcon}<span>${escapeHtml(messages.navSetup)}</span></a>
      </div>
    </div>
  </header>
`;

const renderFooter = ({ locale, messages }) => `
  <footer class="site-footer">
    <div class="footer-inner">
      ${brand(locale, messages)}
      <p>${escapeHtml(messages.footer)}</p>
      <nav class="footer-links" aria-label="${escapeHtml(locale.ui.navigation)}">
        <a href="${locale.prefix}/assets/">${escapeHtml(messages.navAssets)}</a>
        <a href="${locale.prefix}/docs/">${escapeHtml(locale.ui.documentation)}</a>
        <a href="${githubUrl}">GitHub</a>
        <span>© <span data-current-year></span> Ashfox</span>
      </nav>
    </div>
  </footer>
`;

const renderAlternateLinks = (siteOrigin, alternatives = []) => {
  const defaultOption = alternatives.find((option) => option.code === defaultLocale.code);
  const links = defaultOption
    ? [...alternatives, { code: 'x-default', route: defaultOption.route }]
    : alternatives;
  return links
    .map(
      (option) =>
        `<link rel="alternate" hreflang="${option.code}" href="${absoluteUrl(siteOrigin, option.route)}">`,
    )
    .join('');
};

const renderHead = ({
  alternatives,
  assets,
  canonical,
  config,
  description,
  locale,
  pageTitle,
  robots,
  socialAlt,
  socialImage,
  structuredData,
}) => `  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="description" content="${escapeHtml(description)}">
    <meta name="theme-color" content="#0b0b0c">
    <meta name="robots" content="${escapeHtml(robots)}">
    <meta property="og:type" content="website">
    <meta property="og:locale" content="${locale.ogLocale}">
    <meta property="og:site_name" content="Ashfox">
    <meta property="og:title" content="${escapeHtml(pageTitle)}">
    <meta property="og:description" content="${escapeHtml(description)}">
    <meta property="og:url" content="${escapeHtml(canonical)}">
    <meta property="og:image" content="${escapeHtml(socialImage)}">
    <meta property="og:image:type" content="image/png">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta property="og:image:alt" content="${escapeHtml(socialAlt)}">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapeHtml(pageTitle)}">
    <meta name="twitter:description" content="${escapeHtml(description)}">
    <meta name="twitter:image" content="${escapeHtml(socialImage)}">
    <meta name="twitter:image:alt" content="${escapeHtml(socialAlt)}">
    ${config.siteOrigin ? `<link rel="canonical" href="${escapeHtml(canonical)}">` : ''}
    ${renderAlternateLinks(config.siteOrigin, alternatives)}
    <link rel="icon" href="/brand/ashfox-mark.svg" type="image/svg+xml">
    <link rel="stylesheet" href="${assets.css}">
    <script type="module" src="${assets.js}"></script>
    ${structuredDataScript(structuredData)}
    <title>${escapeHtml(pageTitle)}</title>
  </head>`;

export const pageShell = ({
  active,
  assets,
  body,
  bodyClass = active === 'product' ? 'landing-page' : '',
  config,
  description,
  locale = defaultLocale,
  canonicalPath,
  alternatives,
  path,
  robots = 'index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1',
  structuredData,
  title,
}) => {
  const messages = siteMessages(locale);
  const pageTitle = title === 'Ashfox' ? `Ashfox: ${messages.pageTitle}` : `${title} | Ashfox`;
  const canonical = absoluteUrl(config.siteOrigin, canonicalPath ?? path);
  const socialImage = absoluteUrl(
    config.siteOrigin,
    assets.social[active === 'docs' ? 'docs' : 'landing'],
  );
  const socialAlt = active === 'docs' ? messages.socialDocs : messages.socialLanding;
  const classAttr = bodyClass ? ` class="${escapeHtml(bodyClass)}"` : '';
  return `<!doctype html>
<html lang="${locale.code}">
${renderHead({
  alternatives,
  assets,
  canonical,
  config,
  description,
  locale,
  pageTitle,
  robots,
  socialAlt,
  socialImage,
  structuredData,
})}
  <body${classAttr} data-site-copy="${escapeHtml(JSON.stringify(messages))}" data-agent-guide-url="${escapeHtml(agentGuideUrl(config))}">
    <a class="skip-link" href="#main">${escapeHtml(locale.ui.skip)}</a>
    ${siteHeader({ active, locale, alternatives, messages })}
    ${body}
    ${renderFooter({ locale, messages })}
  </body>
</html>`;
};
