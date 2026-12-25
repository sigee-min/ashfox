import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Script } from 'node:vm';
import { WINDOWED_WORLDS } from '../../src/templates/landingData.mjs';
import { buildStdlibCatalog } from '../stdlib.mjs';
import { buildSocialCardPng } from './socialPng.mjs';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

const CSS_FILES = [
  'tokens.css',
  'shell.css',
  'landing.css',
  'studio.css',
  'studioGallery.css',
  'studioStage.css',
  'studioInspector.css',
  'studioResponsive.css',
  'docs.css',
];
const JS_TAIL_FILES = ['viewerReady.js', 'landing.js', 'docs-client.js'];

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
const fontRoot = fileURLToPath(new URL('../../assets/fonts', import.meta.url));

/** Publishes each font under a content hash; returns `{ fileName: href }`. */
const writeFonts = async (outputRoot) => {
  const files = (await readdir(fontRoot)).filter((file) => file.endsWith('.woff2'));
  return Object.fromEntries(
    await Promise.all(
      files.map(async (file) => [file, await hashedAsset(fontRoot, outputRoot, file)]),
    ),
  );
};

export const buildBaseStaticAssets = async ({ sourceRoot, outputRoot }) => {
  const fonts = await writeFonts(outputRoot);
  const fontFaces = (await readFile(path.join(fontRoot, 'fonts.css'), 'utf8')).replace(
    /[a-z0-9-]+\.woff2/gu,
    (file) => {
      if (!fonts[file]) throw new Error(`fonts.css names a missing font: ${file}`);
      return fonts[file];
    },
  );
  const cssBundle = [
    fontFaces,
    ...(await Promise.all(CSS_FILES.map((file) => readFile(path.join(sourceRoot, file), 'utf8')))),
  ].join('\n');
  const jsTail = (
    await Promise.all(JS_TAIL_FILES.map((file) => readFile(path.join(sourceRoot, file), 'utf8')))
  ).join('\n');
  const social = {};
  for (const kind of ['landing', 'docs']) {
    const bytes = buildSocialCardPng(kind);
    await writeFile(path.join(outputRoot, kind === 'docs' ? 'og-docs.png' : 'og.png'), bytes);
    const name = `site-social-${kind}-${shortHash(bytes)}.png`;
    await writeFile(path.join(outputRoot, 'static', name), bytes);
    social[kind] = `/static/${name}`;
  }
  return {
    social,
    fonts,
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

/** The published entry of each world of the landing page. */
const linkWorlds = (catalog, assets) => {
  assets.worldWindows = {};
  for (const { id } of WINDOWED_WORLDS) {
    const entry = catalog.find((item) => item.id === id);
    if (entry?.outputHref) assets.worldWindows[id] = entry.outputHref;
  }
};

export const buildLandingOutputs = async (repoRoot) => {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [path.join(repoRoot, 'scripts/landing/build.js')],
    {
      cwd: repoRoot,
      env: { ...process.env, ASHFOX_CLI_PREBUILT: '1' },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
};

const EXCLUDED_CATALOG_FILES = new Set([
  'viewer.js',
  'studio.js',
  'basis_transcoder.js',
  'basis_transcoder.wasm',
]);

const copyBasisTranscoderBesideBundles = async (repoRoot, bundles) => {
  const srcDir = path.join(repoRoot, 'node_modules/three/examples/jsm/libs/basis');
  const seen = new Set();
  const copies = [];
  for (const { outPath, bytes } of bundles) {
    for (const [, name] of bytes
      .toString('utf8')
      .matchAll(/new URL\(["']\.\/(basis_transcoder\.(?:js|wasm))["']/g)) {
      const dest = path.join(path.dirname(outPath), name);
      if (seen.has(dest)) continue;
      seen.add(dest);
      copies.push(cp(path.join(srcDir, name), dest));
    }
  }
  await Promise.all(copies);
};

export const bundleLandingAndStudio = async ({
  repoRoot,
  outputRoot,
  assets,
  landingBuilt = false,
}) => {
  if (!landingBuilt) await buildLandingOutputs(repoRoot);
  const [viewerBytes, studioBytes, catalogRaw] = await Promise.all([
    readFile(path.join(repoRoot, 'dist/landing/viewer.js')),
    readFile(path.join(repoRoot, 'dist/landing/studio.js')),
    readFile(path.join(repoRoot, 'dist/landing/catalog.json'), 'utf8'),
  ]);
  const viewerName = `viewer-${shortHash(viewerBytes)}.js`;
  const studioName = `studio-${shortHash(studioBytes)}.js`;
  const viewerOutPath = path.join(outputRoot, 'static', viewerName);
  const studioOutPath = path.join(outputRoot, 'static', studioName);
  assets.viewerJs = `/static/${viewerName}`;
  assets.studioJs = `/static/${studioName}`;
  const catalog = JSON.parse(catalogRaw);

  const tCopyStart = performance.now();
  await rm(path.join(outputRoot, 'media/catalog'), { recursive: true, force: true });
  await Promise.all([
    writeFile(viewerOutPath, viewerBytes),
    writeFile(studioOutPath, studioBytes),
    copyBasisTranscoderBesideBundles(repoRoot, [
      { outPath: viewerOutPath, bytes: viewerBytes },
      { outPath: studioOutPath, bytes: studioBytes },
    ]),
    cp(path.join(repoRoot, 'dist/landing'), path.join(outputRoot, 'media/catalog'), {
      recursive: true,
      filter: (source) => !EXCLUDED_CATALOG_FILES.has(path.basename(source)),
    }),
    cp(path.join(repoRoot, 'dist/docs-delivery'), path.join(outputRoot, 'downloads'), {
      recursive: true,
    }),
  ]);
  linkWorlds(catalog, assets);
  const stdlibCatalog = await buildStdlibCatalog({ repoRoot, catalog });
  // Not served to pages: the catalog check reads it to prove every std module is in use.
  const landingThumbsDir = path.join(repoRoot, 'dist/landing/thumbs');
  await Promise.all([
    writeFile(
      path.join(outputRoot, 'media/catalog/stdlib-catalog.json'),
      JSON.stringify(stdlibCatalog),
    ),
    existsSync(landingThumbsDir)
      ? mkdir(path.join(outputRoot, 'media/catalog/thumbs'), { recursive: true }).then(() =>
          cp(landingThumbsDir, path.join(outputRoot, 'media/catalog/thumbs'), { recursive: true }),
        )
      : Promise.resolve(),
  ]);
  console.log(
    `Copied site catalog & docs delivery (${((performance.now() - tCopyStart) / 1000).toFixed(2)}s)`,
  );
  return { catalog };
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
          commands: doc.commands,
        })),
      ),
    );
    const searchName = `docs-search-${locale.code}-${shortHash(payload)}.json`;
    await writeFile(path.join(outputRoot, 'static', searchName), payload);
    assets.docsSearch[locale.code] = `/static/${searchName}`;
  }
  return docsByLocale;
};
