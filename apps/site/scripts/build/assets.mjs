import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Script } from 'node:vm';
import { buildStdlibCatalog } from '../stdlib.mjs';

const require = createRequire(import.meta.url);

const CSS_FILES = ['tokens.css', 'shell.css', 'landing.css', 'studio.css', 'stdlib.css', 'docs.css'];
const JS_TAIL_FILES = [
  'landing/diffData.js',
  'landing/diffStage.js',
  'landing.js',
  'hero-canvas.js',
  'docs-client.js',
];

const shortHash = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 12);

const hashedAsset = async (sourceRoot, outputRoot, sourceName, transform) => {
  const source = await readFile(path.join(sourceRoot, sourceName));
  const bytes = transform ? Buffer.from(transform(source.toString('utf8'))) : source;
  const extension = path.extname(sourceName);
  if (extension === '.js') new Script(bytes.toString('utf8'));
  const name = path.basename(sourceName, extension);
  const outputName = `${name}-${shortHash(bytes)}${extension}`;
  await writeFile(path.join(outputRoot, 'static', outputName), bytes);
  return `/static/${outputName}`;
};

export const buildBaseStaticAssets = async ({ sourceRoot, publicRoot, outputRoot }) => {
  const cssBundle = (
    await Promise.all(CSS_FILES.map((file) => readFile(path.join(sourceRoot, file), 'utf8')))
  ).join('\n');
  const jsTail = (
    await Promise.all(JS_TAIL_FILES.map((file) => readFile(path.join(sourceRoot, file), 'utf8')))
  ).join('\n');
  const social = {};
  for (const kind of ['landing', 'docs']) {
    const bytes = await readFile(path.join(publicRoot, kind === 'docs' ? 'og-docs.png' : 'og.png'));
    const name = `site-social-${kind}-${shortHash(bytes)}.png`;
    await writeFile(path.join(outputRoot, 'static', name), bytes);
    social[kind] = `/static/${name}`;
  }
  return {
    social,
    docsSearch: {},
    css: await hashedAsset(sourceRoot, outputRoot, 'tokens.css', () => cssBundle),
    js: await hashedAsset(
      sourceRoot,
      outputRoot,
      'site.js',
      (source) => `'use strict';\n(() => {\n${source}\n${jsTail}\n})();\n`,
    ),
  };
};

const readOrBuildStudioBytes = async (repoRoot, sourceRoot) => {
  const landingStudioPath = path.join(repoRoot, 'dist/landing/studio.js');
  if (existsSync(landingStudioPath)) return readFile(landingStudioPath);
  const esbuild = require('esbuild');
  const bundled = esbuild.buildSync({
    entryPoints: [path.join(sourceRoot, 'studio/index.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });
  return bundled.outputFiles[0].contents;
};

export const bundleLandingAndStudio = async ({ repoRoot, sourceRoot, outputRoot, assets }) => {
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/landing/build.js')], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  for (const [key, file] of [
    ['viewerJs', 'viewer.js'],
    ['heroModel', 'griffin.glb'],
  ]) {
    const bytes = await readFile(path.join(repoRoot, 'dist/landing', file));
    const ext = path.extname(file);
    const name = `${path.basename(file, ext)}-${shortHash(bytes)}${ext}`;
    await writeFile(path.join(outputRoot, 'static', name), bytes);
    assets[key] = `/static/${name}`;
  }
  const studioBytes = await readOrBuildStudioBytes(repoRoot, sourceRoot);
  const studioName = `studio-${shortHash(studioBytes)}.js`;
  await writeFile(path.join(outputRoot, 'static', studioName), studioBytes);
  assets.studioJs = `/static/${studioName}`;

  const catalog = JSON.parse(
    await readFile(path.join(repoRoot, 'dist/landing/catalog.json'), 'utf8'),
  );
  await cp(path.join(repoRoot, 'dist/landing'), path.join(outputRoot, 'media/catalog'), {
    recursive: true,
    filter: (source) => !['viewer.js', 'studio.js'].includes(path.basename(source)),
  });
  const stdlibCatalog = await buildStdlibCatalog({ repoRoot, catalog });
  const stdlibBytes = Buffer.from(JSON.stringify(stdlibCatalog));
  await writeFile(path.join(outputRoot, 'media/catalog/stdlib-catalog.json'), stdlibBytes);
  assets.stdlibCatalog = `/media/catalog/stdlib-catalog.json?v=${shortHash(stdlibBytes)}`;
  const stdlibDomains = { core: 0, model: 0, structure: 0, vfx: 0, sprite: 0, sound: 0 };
  for (const mod of stdlibCatalog) {
    stdlibDomains[mod.domain] = (stdlibDomains[mod.domain] || 0) + 1;
  }
  const landingThumbsDir = path.join(repoRoot, 'dist/landing/thumbs');
  if (existsSync(landingThumbsDir)) {
    await mkdir(path.join(outputRoot, 'media/catalog/thumbs'), { recursive: true });
    await cp(landingThumbsDir, path.join(outputRoot, 'media/catalog/thumbs'), { recursive: true });
  }
  await cp(path.join(repoRoot, 'dist/docs-delivery'), path.join(outputRoot, 'downloads'), {
    recursive: true,
  });
  await cp(path.join(repoRoot, 'assets/docs'), path.join(outputRoot, 'media/guides'), {
    recursive: true,
    filter: (source) => !source.endsWith('receipt.json'),
  });
  return { catalog, stdlibMeta: { total: stdlibCatalog.length, domains: stdlibDomains } };
};

export const buildDocsSearch = async ({ documents, locales, outputRoot, assets }) => {
  const docsByLocale = new Map();
  for (const doc of documents) {
    const list = docsByLocale.get(doc.locale.code);
    if (list) list.push(doc);
    else docsByLocale.set(doc.locale.code, [doc]);
  }
  for (const locale of locales) {
    const localeDocs = docsByLocale.get(locale.code) ?? [];
    const payload = Buffer.from(
      JSON.stringify(
        localeDocs.map((doc) => ({
          title: doc.title,
          section: doc.sectionLabel,
          route: doc.route,
          description: doc.description,
          headings: doc.toc.map((t) => t.text),
        })),
      ),
    );
    const searchName = `docs-search-${locale.code}-${shortHash(payload)}.json`;
    await writeFile(path.join(outputRoot, 'static', searchName), payload);
    assets.docsSearch[locale.code] = `/static/${searchName}`;
  }
  return docsByLocale;
};
