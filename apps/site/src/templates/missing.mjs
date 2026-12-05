import { pageShell } from './shell.mjs';

export const renderNotFoundPage = ({ assets, config }) =>
  pageShell({
    active: '',
    assets,
    config,
    description: 'The requested Ashfox page could not be found.',
    path: '/404.html',
    robots: 'noindex,follow',
    title: 'Page not found',
    body: `
      <main id="main" class="missing-page">
        <h1>Page not found.</h1>
        <p>The page may have moved. Start from the home page, the assets, or the docs.</p>
        <div class="missing-actions">
          <a class="button button-primary" href="/">Home</a>
          <a class="button button-ghost" href="/assets/">Assets</a>
          <a class="button button-ghost" href="/docs/">Docs</a>
        </div>
      </main>
    `,
  });
