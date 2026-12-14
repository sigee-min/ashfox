import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { exists } from './fs.mjs';
import registry from '../../../../scripts/quality/retiredRegistry.js';

const REQUIRED_METADATA = [
  '<meta name="description"',
  '<meta name="robots"',
  '<meta property="og:title"',
  '<meta property="og:description"',
  '<meta property="og:url"',
  '<meta property="og:image"',
  '<meta name="twitter:card"',
  '<link rel="canonical"',
];

const checkHtmlHref = async (file, href, ids, outputRoot, failures) => {
  if (/^(?:https?:|mailto:)/.test(href) || href === '/' || href.startsWith('/?')) return;
  if (href.startsWith('#')) {
    if (!ids.has(href.slice(1))) failures.push(`${file}: missing local anchor ${href}`);
    return;
  }
  const [cleanHref, hash] = href.split('#');
  const pathname = cleanHref.split('?')[0];
  if (!pathname.startsWith('/')) return;
  const target = pathname.endsWith('/')
    ? path.join(outputRoot, pathname, 'index.html')
    : path.join(outputRoot, pathname);
  if (!(await exists(target))) {
    failures.push(`${file}: missing link target ${href}`);
    return;
  }
  if (hash && target.endsWith('.html')) {
    const targetHtml = await readFile(target, 'utf8');
    if (!targetHtml.includes(`id="${hash}"`)) {
      failures.push(`${file}: missing target anchor ${href}`);
    }
  }
};

const checkHtmlSources = async (file, html, outputRoot, failures) => {
  const sources = [...html.matchAll(/\ssrc="([^"]+)"/g)].map((match) => match[1]);
  await Promise.all(
    sources.map(async (source) => {
      if (/^(?:https?:|data:)/.test(source)) return;
      const pathname = source.split(/[?#]/)[0];
      if (!pathname.startsWith('/')) return;
      if (!(await exists(path.join(outputRoot, pathname)))) {
        failures.push(`${file}: missing source asset ${source}`);
      }
    }),
  );
};

const checkHtmlMetadata = (file, html, indexedCanonicalUrls, failures) => {
  for (const metadata of REQUIRED_METADATA) {
    if (!html.includes(metadata)) {
      failures.push(`${file}: missing SEO metadata ${metadata}`);
    }
  }
  if (path.basename(file) === '404.html') return;
  const canonical = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
  if (!canonical) failures.push(`${file}: canonical URL is missing`);
  else indexedCanonicalUrls.push(canonical);
};

const collectHtmlIds = (file, html, failures) => {
  const ids = new Set();
  const duplicates = new Set();
  for (const match of html.matchAll(/\sid="([^"]+)"/g)) {
    const id = match[1];
    if (ids.has(id)) duplicates.add(id);
    else ids.add(id);
  }
  for (const id of duplicates) {
    failures.push(`${file}: duplicate id "${id}"`);
  }
  return ids;
};

export const checkHtmlPages = async (htmlFiles, outputRoot, failures) => {
  const indexedCanonicalUrls = [];
  await Promise.all(
    htmlFiles.map(async (file) => {
      const html = await readFile(file, 'utf8');
      for (const violation of registry.scanRetiredContractViolations(file, html))
        failures.push(file + ': ' + violation.message + ' is published');
      const ids = collectHtmlIds(file, html, failures);
      const hrefs = [...html.matchAll(/\shref="([^"]+)"/g)].map((match) => match[1]);
      await Promise.all([
        ...hrefs.map((href) => checkHtmlHref(file, href, ids, outputRoot, failures)),
        checkHtmlSources(file, html, outputRoot, failures),
      ]);
      if (/localhost|127\.0\.0\.1/.test(html)) {
        failures.push(`${file}: local development origin leaked into output`);
      }
      if (/\/gallery\/|\/demos\/|data-agent-demo|data-scroll-story/.test(html)) {
        failures.push(`${file}: retired gallery or demo markup is published`);
      }
      checkHtmlMetadata(file, html, indexedCanonicalUrls, failures);
    }),
  );
  return indexedCanonicalUrls;
};

export const checkOutputArtifacts = async (
  outputRoot,
  outputFiles,
  indexedCanonicalUrls,
  failures,
) => {
  if (outputFiles.some((file) => file.endsWith('.map'))) {
    failures.push('source maps must not be present in the static site output');
  }
  for (const required of ['_headers', 'og.png', 'robots.txt', 'sitemap.xml']) {
    if (!(await exists(path.join(outputRoot, required)))) {
      failures.push(`static site output is missing ${required}`);
    }
  }
  for (const retiredDirectory of ['gallery', 'demos']) {
    try {
      if ((await stat(path.join(outputRoot, retiredDirectory))).isDirectory()) {
        failures.push(`retired ${retiredDirectory} output is still published`);
      }
    } catch {
      // Absence is the required hardcut state.
    }
  }
  const sitemapPath = path.join(outputRoot, 'sitemap.xml');
  if (!(await exists(sitemapPath))) return;
  const sitemap = await readFile(sitemapPath, 'utf8');
  for (const canonical of indexedCanonicalUrls) {
    if (!sitemap.includes(`<loc>${canonical}</loc>`)) {
      failures.push(`sitemap is missing canonical URL ${canonical}`);
    }
  }
  if (sitemap.includes('/gallery/') || sitemap.includes('/demos/')) {
    failures.push('sitemap still publishes retired gallery or demo routes');
  }
};
