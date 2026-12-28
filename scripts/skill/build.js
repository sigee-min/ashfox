'use strict';
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { marked } = require('marked');
const { collectDirectoryFiles } = require('../shared');
const { DOMAIN_IDS } = require('../landing/domains');
const { assetUrl } = require('../release/repository');
const { readStable, interpolateStableDocPlaceholders } = require('../release/stable');
const registry = require('../../docs/locales.json');
const stable = readStable();
const docsRoot = path.resolve(__dirname, '../../docs');
const skillRoot = path.join(docsRoot, 'skills/ashfox');
const skillFiles = [{ path: 'SKILL.md' }, { path: 'agents/openai.yaml', clients: ['codex'] }];
const releaseFiles = skillFiles.map((file) => file.path);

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
    if (page.studioDomain !== undefined && !DOMAIN_IDS.includes(page.studioDomain)) {
      throw new Error(`Invalid studioDomain for ${page.source}`);
    }
    routes.set(page.source, locale.prefix + page.route);
    publishedRoutes.add(page.route);
  }
  return routes;
};

const loadRevisions = (translationRoot, locale, routes) => {
  if (locale.code === registry.default) return {};
  const revisions = JSON.parse(readFileSync(path.join(translationRoot, 'revisions.json'), 'utf8'));
  for (const key of Object.keys(revisions)) {
    if (!routes.has(key) || !/^[a-f0-9]{64}$/.test(revisions[key])) {
      throw new Error(`Invalid translation revision: ${locale.code}/${key}`);
    }
  }
  return revisions;
};

const serializeCodeFence = ({ text, lang = '' }) => {
  const marker = lang.includes('`') ? '~' : '`';
  let longestRun = 0;
  for (const [run] of text.matchAll(marker === '~' ? /~+/g : /`+/g)) {
    if (run.length > longestRun) longestRun = run.length;
  }
  const fence = marker.repeat(Math.max(3, longestRun + 1));
  // Marked already unescaped the info string when it created the token.
  const info = lang.replaceAll('\\', '\\\\');
  const opener = info ? `${fence} ${info}` : fence;
  return text.length > 0 ? `${opener}\n${text}\n${fence}` : `${opener}\n${fence}`;
};

const loadDocumentationPage = (page, { docsRoot, locale, revisions, translationRoot, release }) => {
  const original = readFileSync(path.join(docsRoot, page.source), 'utf8');

  let markdown = original;
  const isTranslatedLocale = locale.code !== registry.default;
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
    markdown = readFileSync(path.join(translationRoot, page.source), 'utf8');
    // Only top-level fences participate in source-code indices, not container or indented code.
    const codeBlocks = marked
      .lexer(original)
      .filter((token) => token.type === 'code' && token.codeBlockStyle !== 'indented')
      .map(serializeCodeFence);
    markdown = markdown.replace(/\{\{source-code:(\d+)\}\}/g, (_match, index) => {
      if (!codeBlocks[Number(index)]) {
        throw new Error(`Unknown source code block: ${page.source}:${index}`);
      }
      return codeBlocks[Number(index)];
    });
  }
  const resolve = (text) =>
    interpolateStableDocPlaceholders(text, release)
      .replaceAll(stable.cli, release.cli)
      .replaceAll(stable.starter, release.starter);
  return { page, original: resolve(original), markdown: resolve(markdown) };
};
const loadCatalogue = (docsRoot, locale, release = stable) => {
  const catalog = JSON.parse(readFileSync(path.join(docsRoot, 'public.json'), 'utf8'));
  const pages = catalog.flatMap((section) =>
    section.pages.map((page) => ({
      ...page,
      section: section.id,
      sectionLabel: section.label,
    })),
  );
  const routes = collectPageRoutes(pages, locale);
  const translationRoot = path.join(docsRoot, 'translations', locale.code);
  const revisions = loadRevisions(translationRoot, locale, routes);
  return {
    routes,
    pages: pages.map((page) =>
      loadDocumentationPage(page, { docsRoot, locale, revisions, translationRoot, release }),
    ),
  };
};

const validateSkillSources = () => {
  const actualFiles = collectDirectoryFiles(skillRoot, { ignoredDirs: [] }).map(
    (entry) => entry.relative,
  );
  if (JSON.stringify(actualFiles) !== JSON.stringify(releaseFiles)) {
    throw new Error(`ashfox skill files must be exactly: ${releaseFiles.join(', ')}`);
  }
  const skillMarkdown = readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8');
  if (
    !/^---\nname: ashfox\ndescription: [^\n]+\n---\n/.test(skillMarkdown) ||
    skillMarkdown.includes('TODO')
  ) {
    throw new Error('ashfox SKILL.md metadata is invalid or incomplete.');
  }
  const openAiMetadata = readFileSync(path.join(skillRoot, 'agents', 'openai.yaml'), 'utf8');
  if (!openAiMetadata.includes('$ashfox')) {
    throw new Error('ashfox skill default prompt must invoke $ashfox.');
  }
};

const buildCatalogue = (version) => {
  validateSkillSources();
  if (!version) throw new Error('Missing CLI release version');
  const release = {
    version,
    cli: assetUrl('v' + version, 'ashfox-cli.tgz'),
    starter: assetUrl('v' + version, 'starter.zip'),
  };
  const docs = {};
  for (const locale of registry.locales) {
    const prefix = locale.code === registry.default ? '' : 'translations/' + locale.code + '/';
    const { pages, routes } = loadCatalogue(docsRoot, locale, release);
    for (const { page, markdown } of pages) {
      docs[prefix + page.source] = markdown;
      marked.walkTokens(marked.lexer(markdown), (token) => {
        if (!['link', 'image'].includes(token.type) || /^(?:[a-z]+:|[/?#])/i.test(token.href))
          return;
        const relative = path.posix.join(
          path.posix.dirname(page.source),
          token.href.split(/[?#]/)[0],
        );
        if (routes.has(relative)) return;
        if (!/^showcase\/[a-zA-Z0-9_/-]+\.ashfox$/.test(relative))
          throw new Error('Unpublished reference: ' + relative);
        docs[prefix + relative] = readFileSync(path.join(docsRoot, relative), 'utf8');
      });
    }
  }
  const skill = skillFiles.map((file) => ({
    ...file,
    content: file.clients
      ? readFileSync(path.join(skillRoot, file.path), 'utf8')
      : docs['skills/ashfox/' + file.path],
  }));
  return { docs, skill };
};
module.exports = { releaseFiles, loadCatalogue, buildCatalogue };
