import { escapeHtml } from '@ashfox/internal-contracts';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const writeRoute = async (outputRoot, route, html) => {
  const relative =
    route === '/' ? 'index.html' : path.join(route.replace(/^\/|\/$/g, ''), 'index.html');
  const destination = path.join(outputRoot, relative);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, html);
};

const sitemap = (routes, siteOrigin) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${routes.map((route) => `  <url><loc>${escapeHtml(new URL(route, siteOrigin).toString())}</loc></url>`).join('\n')}
</urlset>
`;

const buildHeadersText = (locales) => `/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()

/agent.md
  Content-Type: text/markdown; charset=utf-8
  Cache-Control: public, max-age=0, must-revalidate

/*.html
  Cache-Control: public, max-age=0, must-revalidate

${locales.map((locale) => `${locale.prefix}/assets/*\n  Cache-Control: public, max-age=0, must-revalidate\n${locale.prefix}/docs/*\n  Cache-Control: public, max-age=0, must-revalidate`).join('\n')}

/static/*
  Cache-Control: public, max-age=31536000, immutable

/static/basis_transcoder.js
  ! Cache-Control
  Content-Type: text/javascript; charset=utf-8
  Cache-Control: public, max-age=0, must-revalidate

/static/basis_transcoder.wasm
  ! Cache-Control
  Content-Type: application/wasm
  Cache-Control: public, max-age=0, must-revalidate

/brand/*
  Cache-Control: public, max-age=3600, must-revalidate

/og.png
  Cache-Control: public, max-age=86400

/robots.txt
  Cache-Control: public, max-age=3600

/sitemap.xml
  Cache-Control: public, max-age=3600

/media/*
  Cache-Control: public, max-age=0, must-revalidate

/media/catalog/*
  Cache-Control: public, max-age=0, must-revalidate

/media/catalog/*.glb
  Content-Type: model/gltf-binary
  Cache-Control: public, max-age=0, must-revalidate

/downloads/*
  Cache-Control: public, max-age=0, must-revalidate

/skills/ashfox/*
  Cache-Control: public, max-age=0, must-revalidate

/skills/ashfox/ashfox.skill
  Content-Type: application/zip

/skills/ashfox/ashfox.zip
  Content-Type: application/zip
`;

export const writeSiteControlFiles = async ({
  outputRoot,
  siteOrigin,
  locales,
  documents,
  stableCli,
}) => {
  await writeFile(path.join(outputRoot, '_headers'), buildHeadersText(locales));
  await writeFile(
    path.join(outputRoot, '_redirects'),
    [
      '/home / 301',
      '/home/ / 301',
      '/docs /docs/ 301',
      `/downloads/ashfox-cli.tgz ${stableCli} 302`,
      '',
    ].join('\n'),
  );
  await writeFile(
    path.join(outputRoot, 'robots.txt'),
    `User-agent: *\nAllow: /\n\nSitemap: ${siteOrigin}/sitemap.xml\n`,
  );
  await writeFile(
    path.join(outputRoot, 'sitemap.xml'),
    sitemap(
      [
        ...locales.map((locale) => `${locale.prefix}/`),
        ...locales.map((locale) => `${locale.prefix}/assets/`),
        ...documents.map((document) => document.route),
      ],
      siteOrigin,
    ),
  );
};
