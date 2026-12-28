import { loadCatalogue } from '../../../scripts/skill/build.js';
import { defaultLocale, localizedRoute } from './locales.mjs';
import path from 'node:path';

import { escapeHtml } from '@ashfox/internal-contracts';
import { Marked, Renderer } from 'marked';
import htmlEntities from './htmlEntities.json' with { type: 'json' };

// A relative destination cannot contain a scheme delimiter or entity before its path.
const isSafeDestination = (href) => /^(?:https?:|mailto:|tel:|[^:/?#&]*(?:[/?#]|$))/i.test(href);

const inlineLiterals = {
  html({ text }) {
    return text.startsWith('<!--') ? '' : escapeHtml(text);
  },
  text(token) {
    return token.escaped ? escapeHtml(token.text) : false;
  },
};

const documentationMarkdown = (relativePath, routes) =>
  new Marked({
    gfm: true,
    renderer: {
      ...inlineLiterals,
      table(token) {
        return `<div class="doc-table-scroll" tabindex="0">${Renderer.prototype.table.call(this, token)}</div>\n`;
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
    .replace(/[^a-z0-9가-힣]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'section';

// HTML numeric references to these C1 controls use Windows-1252 replacements.
const c1Replacements = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152,
  0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122,
  0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];

const decodeEntity = (entity, reference) => {
  if (!reference.startsWith('#')) {
    const codepoints = htmlEntities[entity];
    return codepoints ? String.fromCodePoint(...codepoints) : entity;
  }
  const hexadecimal = /^#[xX]/.test(reference);
  const value = Number.parseInt(reference.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
  if (value === 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return '\uFFFD';
  return String.fromCodePoint(c1Replacements[value - 0x80] ?? value);
};

// htmlEntities.json is generated from https://html.spec.whatwg.org/entities.json
// by mapping each of its 2231 keys to its codepoints array and serializing with
// JSON.stringify. Legacy forms without a semicolon are included in the source
// data but are not decoded here.
// Strip actual markup first, then decode the renderer's escapes and numeric references
// exactly once so literal inline code remains text, even when it looks like HTML.
const renderedText = (html) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&([A-Za-z][A-Za-z0-9]*|#(?:[xX][\da-fA-F]+|\d+));/g, decodeEntity)
    .trim();

// Render link labels and image alternatives without their destinations in plain-text previews.
function renderLabel({ tokens }) {
  return this.parser.parseInline(tokens);
}

const previewMarkdown = new Marked({
  renderer: {
    ...inlineLiterals,
    link: renderLabel,
    image(token) {
      return isSafeDestination(token.href) ? renderLabel.call(this, token) : escapeHtml(token.text);
    },
    br: () => ' ',
  },
});

const descriptionFromParagraph = (tokens) => {
  for (const token of tokens) {
    if (token.type !== 'paragraph') continue;
    const source = token.raw.replace(/\s+/g, ' ').trim();
    if (source.length <= 30 || source.startsWith('#') || source.startsWith('|')) continue;
    const html = previewMarkdown.Parser.parseInline(token.tokens, previewMarkdown.defaults);
    const text = renderedText(html).replace(/[ \t\r\n]+/g, ' ');
    if (text) return text;
  }
  return 'ashfox guides for creating, reviewing, saving, and exporting low-poly assets.';
};

const resolveDestination = (href, relativePath, routes) => {
  if (!href || /^(?:[a-z][a-z0-9+.-]*:|[/?#])/i.test(href)) return href;
  const fragment = href.indexOf('#');
  const beforeHash = fragment < 0 ? href : href.slice(0, fragment);
  const hash = fragment < 0 ? '' : href.slice(fragment);
  const queryStart = beforeHash.indexOf('?');
  const targetPath = queryStart < 0 ? beforeHash : beforeHash.slice(0, queryStart);
  const query = queryStart < 0 ? '' : beforeHash.slice(queryStart);
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(toPosix(relativePath)), targetPath),
  );
  if (resolved.startsWith('showcase/')) {
    return `/${resolved}${query}${hash}`;
  }
  if (!/\.md$/i.test(targetPath)) return href;
  const anchor = hash ? `#${slugify(decodeURIComponent(hash.slice(1)))}` : '';
  const route = routes.get(resolved);
  if (!route) throw new Error(`Public document ${relativePath} links to unpublished ${resolved}.`);
  return route + query + anchor;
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
  let title;
  const usedIds = new Set();
  const nextSuffix = new Map();
  const toc = [];
  const content = html.replace(/<h([1-4])>([\s\S]*?)<\/h\1>/g, (_match, levelValue, inner) => {
    const level = Number(levelValue);
    const text = renderedText(inner);
    if (level === 1) title ??= text;
    const source = original?.[heading++];
    if (original && (!source || source[1] !== levelValue))
      throw new Error('Translation heading structure differs from English');
    const base = slugify(source ? renderedText(source[2]) : text);
    const id = allocateHeadingId(base, usedIds, nextSuffix);
    if (level >= 2) toc.push({ id, level, text });
    return `<h${level} id="${id}">${inner}</h${level}>`;
  });
  if (original && heading !== original.length)
    throw new Error('Translation heading count differs from English');
  return { html: content, toc, title };
};

const renderPage = ({ page, original, markdown }, routes, locale) => {
  const body = (text) => text.replace(/^---\n[\s\S]*?\n---\n/, '');
  const parser = documentationMarkdown(page.source, routes);
  const isTranslatedLocale = locale.code !== defaultLocale.code;
  const tokens = parser.lexer(body(markdown));
  const commands = new Set();
  parser.walkTokens(tokens, (token) => {
    if (token.type !== 'codespan' && token.type !== 'code') return;
    for (const line of token.text.split('\n')) {
      const command = line.trim();
      if (/^(?:npx(?: --no-install)? )?ashfox\s+[a-z-]/.test(command)) commands.add(command);
    }
  });
  const description = descriptionFromParagraph(tokens);
  const rendered = addHeadingIds(
    parser.parser(tokens),
    isTranslatedLocale ? parser.parse(body(original)) : null,
  );
  return {
    relativePath: page.source,
    route: localizedRoute(page.route, locale),
    originalRoute: page.route,
    studioDomain: page.studioDomain,
    locale,
    contentLanguage: locale.code,
    section: page.section,
    sectionLabel: locale.sections[page.section] ?? page.sectionLabel,
    title: rendered.title || path.basename(page.source, '.md'),
    description,
    html: rendered.html,
    toc: rendered.toc,
    commands: [...commands],
  };
};

export const loadDocumentation = async (docsRoot, locale = defaultLocale) => {
  const { pages, routes } = loadCatalogue(docsRoot, locale);
  return pages.map((page) => renderPage(page, routes, locale));
};
