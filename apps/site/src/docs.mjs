import { createHash } from 'node:crypto';
import { localeRegistry, defaultLocale, localizedRoute } from './locales.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { escapeHtml } from '@ashfox/internal-contracts';
import { Marked } from 'marked';

// A relative destination cannot contain a scheme delimiter or entity before its path.
const isSafeDestination = (href) => /^(?:https?:|mailto:|tel:|[^:/?#&]*(?:[/?#]|$))/i.test(href);

const documentationMarkdown = (relativePath, routes) =>
  new Marked({
    gfm: true,
    renderer: {
      html({ text }) {
        return text.startsWith('<!--') ? '' : escapeHtml(text);
      },
      text(token) {
        return token.escaped ? escapeHtml(token.text) : false;
      },
      link(token) {
        if (!isSafeDestination(token.href)) return this.parser.parseInline(token.tokens);
        token.href = resolveDestination(token.href, relativePath, routes);
        return false;
      },
      image(token) {
        if (!isSafeDestination(token.href)) return escapeHtml(token.text);
        token.href = resolveDestination(token.href, relativePath, routes);
        return false;
      },
    },
  });

const toPosix = (value) => value.split(path.sep).join('/');

const slugify = (value) =>
  value
    .normalize('NFC')
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[^a-z0-9가-힣]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'section';

const titleFromMarkdown = (markdown, fallback) => {
  const match = markdown.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : fallback;
};

const descriptionFromMarkdown = (markdown) => {
  const paragraphs = markdown
    .replace(/```[\s\S]*?```/g, '')
    .split(/\n\s*\n/)
    .map((value) => value.replace(/\s+/g, ' ').trim())
    .filter(
      (value) =>
        value.length > 30 &&
        !value.startsWith('#') &&
        !value.startsWith('- ') &&
        !value.startsWith('|'),
    );
  return (
    paragraphs[0] ?? 'ashfox guides for creating, reviewing, saving, and exporting low-poly assets.'
  )
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`]/g, '');
};

const resolveDestination = (href, relativePath, routes) => {
  if (!href || /^(?:[a-z][a-z0-9+.-]*:|[/?#])/i.test(href)) return href;
  const fragment = href.indexOf('#');
  const targetPath = fragment < 0 ? href : href.slice(0, fragment);
  const hash = fragment < 0 ? '' : href.slice(fragment);
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(toPosix(relativePath)), targetPath),
  );
  if (resolved.startsWith('../showcase/')) {
    return `/${resolved.slice(3)}${hash}`;
  }
  if (!/\.md$/i.test(targetPath)) return href;
  const anchor = hash ? `#${slugify(decodeURIComponent(hash.slice(1)))}` : '';
  const route = routes.get(resolved);
  if (!route) throw new Error(`Public document ${relativePath} links to unpublished ${resolved}.`);
  return route + anchor;
};

const allocateHeadingId = (base, usedIds, nextSuffix) => {
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }
  let suffix = nextSuffix.get(base) ?? 2;
  while (usedIds.has(`${base}-${suffix}`)) suffix += 1;
  const id = `${base}-${suffix}`;
  nextSuffix.set(base, suffix + 1);
  usedIds.add(id);
  return id;
};

const addHeadingIds = (html, originalHtml) => {
  const original = originalHtml ? [...originalHtml.matchAll(/<h([1-4])>([\s\S]*?)<\/h\1>/g)] : null;
  let heading = 0;
  const usedIds = new Set();
  const nextSuffix = new Map();
  const toc = [];
  const content = html.replace(/<h([1-4])>([\s\S]*?)<\/h\1>/g, (_match, levelValue, inner) => {
    const level = Number(levelValue);
    const text = inner.replace(/<[^>]*>/g, '').trim();
    const source = original?.[heading++];
    if (original && (!source || source[1] !== levelValue))
      throw new Error('Translation heading structure differs from English');
    const base = slugify(source ? source[2].replace(/<[^>]*>/g, '').trim() : text);
    const id = allocateHeadingId(base, usedIds, nextSuffix);
    if (level >= 2) toc.push({ id, level, text });
    return `<h${level} id="${id}">${inner}</h${level}>`;
  });
  if (original && heading !== original.length)
    throw new Error('Translation heading count differs from English');
  return { html: content, toc };
};

const collectPageRoutes = (pages, locale) => {
  const routes = new Map();
  const publishedRoutes = new Set();
  for (const page of pages) {
    if (
      !/^[a-zA-Z0-9/-]+\.md$/.test(page.source) ||
      page.source.includes('..') ||
      !/^\/docs\/(?:[a-z0-9-]+\/)*$/.test(page.route) ||
      routes.has(page.source) ||
      publishedRoutes.has(page.route)
    ) {
      throw new Error(`Invalid or duplicate public document: ${page.source}`);
    }
    routes.set(page.source, localizedRoute(page.route, locale));
    publishedRoutes.add(page.route);
  }
  return routes;
};

const loadRevisions = async (translationRoot, locale, routes) => {
  if (locale.code === defaultLocale.code) return {};
  const revisions = JSON.parse(
    await readFile(path.join(translationRoot, 'revisions.json'), 'utf8'),
  );
  for (const key of Object.keys(revisions)) {
    if (!routes.has(key) || !/^[a-f0-9]{64}$/.test(revisions[key])) {
      throw new Error(`Invalid translation revision: ${locale.code}/${key}`);
    }
  }
  return revisions;
};

const loadDocumentationPage = async (
  page,
  { docsRoot, locale, revisions, routes, translationRoot },
) => {
  const original = await readFile(path.join(docsRoot, page.source), 'utf8');
  let markdown = original;
  const isTranslatedLocale = locale.code !== defaultLocale.code;
  if (isTranslatedLocale) {
    const expectedHash = createHash('sha256').update(original).digest('hex');
    const recordedHash = revisions[page.source];
    if (!recordedHash) {
      throw new Error(`Missing ${locale.code} translation revision for ${page.source}`);
    }
    if (recordedHash !== expectedHash) {
      throw new Error(
        `Stale ${locale.code} translation for ${page.source}: revision ${recordedHash} !== ${expectedHash}`,
      );
    }
    markdown = await readFile(path.join(translationRoot, page.source), 'utf8');
    const codeBlocks = original.match(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm) ?? [];
    markdown = markdown.replace(/\{\{source-code:(\d+)\}\}/g, (_match, index) => {
      if (!codeBlocks[Number(index)]) {
        throw new Error(`Unknown source code block: ${page.source}:${index}`);
      }
      return codeBlocks[Number(index)];
    });
  }
  const parser = documentationMarkdown(page.source, routes);
  const rendered = addHeadingIds(
    parser.parse(markdown),
    isTranslatedLocale ? parser.parse(original) : null,
  );
  return {
    relativePath: page.source,
    route: localizedRoute(page.route, locale),
    originalRoute: page.route,
    locale,
    contentLanguage: locale.code,
    section: page.section,
    sectionLabel: locale.sections[page.section] ?? page.sectionLabel,
    title: titleFromMarkdown(markdown, path.basename(page.source, '.md')),
    description: descriptionFromMarkdown(markdown),
    html: rendered.html,
    toc: rendered.toc,
  };
};

export const loadDocumentation = async (docsRoot, locale = defaultLocale) => {
  const catalog = JSON.parse(await readFile(path.join(docsRoot, 'public.json'), 'utf8'));
  const pages = catalog.flatMap((section) =>
    section.pages.map((page) => ({
      ...page,
      section: section.id,
      sectionLabel: section.label,
    })),
  );
  const routes = collectPageRoutes(pages, locale);
  const translationRoot = path.join(docsRoot, 'translations', locale.code);
  const revisions = await loadRevisions(translationRoot, locale, routes);
  return Promise.all(
    pages.map((page) =>
      loadDocumentationPage(page, { docsRoot, locale, revisions, routes, translationRoot }),
    ),
  );
};

export const loadAllDocumentation = async (docsRoot) => {
  const documents = (
    await Promise.all(localeRegistry.locales.map((locale) => loadDocumentation(docsRoot, locale)))
  ).flat();
  return documents.map((document) => ({
    ...document,
    alternatives: documents
      .filter((page) => page.relativePath === document.relativePath)
      .map((page) => ({
        code: page.locale.code,
        label: page.locale.label,
        route: page.route,
      })),
  }));
};
