import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { Script } from 'node:vm';
import { WINDOWED_WORLDS } from '../../src/templates/landingData.mjs';
import { buildStdlibCatalog } from '../stdlib.mjs';
import { buildSocialCardPng } from './socialPng.mjs';

const require = createRequire(import.meta.url);
const { readWorldManifest } = require('../../../../library/sdk/spec/worldManifest.ts');
const execFileAsync = promisify(execFile);

const CSS_FILES = ['tokens.css', 'shell.css', 'landing.css', 'studio.css', 'docs.css'];
const JS_TAIL_FILES = ['landing.js', 'docs-client.js'];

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

export const buildBaseStaticAssets = async ({ sourceRoot, outputRoot }) => {
  const cssBundle = (
    await Promise.all(CSS_FILES.map((file) => readFile(path.join(sourceRoot, file), 'utf8')))
  ).join('\n');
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

/** A world's manifest trimmed to a centred chunk window and the settlements standing in it. */
const writeWorldWindow = async (outputRoot, entry, { chunkSpan, diorama }) => {
  const manifestHref = entry.outputHref.split('?')[0];
  const manifestPath = path.join(outputRoot, manifestHref);
  const manifest = readWorldManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
  const perAxis = manifest.chunksPerAxis;
  const lo = Math.floor((perAxis - chunkSpan) / 2);
  const hi = lo + chunkSpan - 1;
  const half = manifest.size / 2;
  const edge = (index) => index * manifest.chunkSize - half;
  const inside = ([x, , z]) => x >= edge(lo) && x <= edge(hi + 1) && z >= edge(lo) && z <= edge(hi + 1);
  const settlements = (manifest.settlements ?? [])
    .map((s) => ({ ...s, placements: (s.placements ?? []).filter((p) => inside(p.position)) }))
    .filter((s) => s.placements.length);
  const chunks = manifest.chunks.filter(
    ({ cx, cz }) => cx >= lo && cx <= hi && cz >= lo && cz <= hi,
  );
  const trimmed = { ...manifest, chunks, settlements };
  if (diorama) {
    delete trimmed.horizonFile;
    delete trimmed.canopyFile;
  }
  const bytes = Buffer.from(JSON.stringify(readWorldManifest(trimmed)));
  await writeFile(path.join(path.dirname(manifestPath), 'window.world.json'), bytes);
  return `${path.posix.dirname(manifestHref)}/window.world.json?v=${shortHash(bytes)}`;
};

const writeWorldWindows = async (outputRoot, catalog, assets) => {
  assets.worldWindows = {};
  for (const world of WINDOWED_WORLDS) {
    const entry = catalog.find((item) => item.id === world.id);
    if (entry?.outputHref) assets.worldWindows[world.id] = await writeWorldWindow(outputRoot, entry, world);
  }
};

const readOrBuildStudioBytes = async (repoRoot, sourceRoot) => {
  const landingStudioPath = path.join(repoRoot, 'dist/landing/studio.js');
  if (existsSync(landingStudioPath)) return readFile(landingStudioPath);
  const esbuild = require('esbuild');
  const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));
  const bundled = esbuild.buildSync({
    entryPoints: [path.join(sourceRoot, 'studio/index.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    loader: SDK_TEXT_LOADERS,
    write: false,
  });
  return bundled.outputFiles[0].contents;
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

export const bundleLandingAndStudio = async ({
  repoRoot,
  sourceRoot,
  outputRoot,
  assets,
  landingBuilt = false,
}) => {
  if (!landingBuilt) {
    execFileSync(process.execPath, [path.join(repoRoot, 'scripts/landing/build.js')], {
      cwd: repoRoot,
      env: { ...process.env, ASHFOX_CLI_PREBUILT: '1' },
      stdio: 'inherit',
    });
  }
  const [viewerBytes, studioBytes, catalogRaw] = await Promise.all([
    readFile(path.join(repoRoot, 'dist/landing/viewer.js')),
    readOrBuildStudioBytes(repoRoot, sourceRoot),
    readFile(path.join(repoRoot, 'dist/landing/catalog.json'), 'utf8'),
  ]);
  const viewerName = `viewer-${shortHash(viewerBytes)}.js`;
  const studioName = `studio-${shortHash(studioBytes)}.js`;
  assets.viewerJs = `/static/${viewerName}`;
  assets.studioJs = `/static/${studioName}`;
  const catalog = JSON.parse(catalogRaw);

  await rm(path.join(outputRoot, 'media/catalog'), { recursive: true, force: true });
  await Promise.all([
    writeFile(path.join(outputRoot, 'static', viewerName), viewerBytes),
    writeFile(path.join(outputRoot, 'static', studioName), studioBytes),
    cp(path.join(repoRoot, 'dist/landing'), path.join(outputRoot, 'media/catalog'), {
      recursive: true,
      filter: (source) => !['viewer.js', 'studio.js'].includes(path.basename(source)),
    }),
    cp(path.join(repoRoot, 'dist/docs-delivery'), path.join(outputRoot, 'downloads'), {
      recursive: true,
    }),
  ]);
  await writeWorldWindows(outputRoot, catalog, assets);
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
  return { catalog, stdlibMeta: { total: stdlibCatalog.length } };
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
