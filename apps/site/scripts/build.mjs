import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import stableRelease from '../../../scripts/release/stable.js';
import { loadAllDocumentation } from '../src/docs.mjs';
import { localeRegistry } from '../src/locales.mjs';
import {
  renderAssetsPage,
  renderDocumentationPage,
  renderLandingPage,
  renderNotFoundPage,
} from '../src/templates/index.mjs';
import { buildBaseStaticAssets, buildDocsSearch, bundleLandingAndStudio } from './build/assets.mjs';
import { writeRoute, writeSiteControlFiles } from './build/metadata.mjs';
import { copyNativeSources, prepareShowcase } from './build/showcase.mjs';

const require = createRequire(import.meta.url);
const { buildSkillRelease } = require('../../../scripts/skill/build.js');

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(siteRoot, '..', '..');
const docsRoot = path.join(repoRoot, 'docs');
const brandRoot = path.join(repoRoot, 'assets', 'brand');
const showcaseRoot = path.join(repoRoot, 'assets', 'showcase', 'shared-creatures');
const showcaseManifestPath = path.join(showcaseRoot, 'showcase.json');
const canonicalWorkspacePath = path.join(
  repoRoot,
  'assets',
  'workspaces',
  'shared-creatures.ashfoxworkspace',
);
const sourceRoot = path.join(siteRoot, 'src');
const publicRoot = path.join(siteRoot, 'public');
const outputRoot = path.join(siteRoot, 'dist');
const siteOrigin = 'https://ashfox.io';

const runPrebuildDocs = () => {
  execFileSync(
    process.execPath,
    [path.join(repoRoot, 'scripts/docs/translations.mjs'), '--check'],
    {
      cwd: repoRoot,
      stdio: 'inherit',
    },
  );
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/docs/build.js')], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
};

const renderPages = async ({
  assets,
  catalog,
  stdlibMeta,
  config,
  showcase,
  documents,
  docsByLocale,
}) => {
  for (const locale of localeRegistry.locales) {
    await writeRoute(
      outputRoot,
      `${locale.prefix}/`,
      renderLandingPage({ assets, catalog, config, showcase, locale }),
    );
    await writeRoute(
      outputRoot,
      `${locale.prefix}/assets/`,
      renderAssetsPage({ assets, catalog, stdlib: stdlibMeta, config, locale }),
    );
  }
  for (const document of documents) {
    await writeRoute(
      outputRoot,
      document.route,
      renderDocumentationPage({
        assets,
        config,
        document,
        documents: docsByLocale.get(document.locale.code) ?? [],
      }),
    );
  }
  await writeFile(path.join(outputRoot, '404.html'), renderNotFoundPage({ assets, config }));
};

const main = async () => {
  runPrebuildDocs();
  await rm(outputRoot, { recursive: true, force: true });
  await mkdir(path.join(outputRoot, 'static'), { recursive: true });
  await mkdir(path.join(outputRoot, 'media', 'showcase'), { recursive: true });
  await mkdir(path.join(outputRoot, 'showcase'), { recursive: true });

  const assets = await buildBaseStaticAssets({ sourceRoot, publicRoot, outputRoot });
  const config = { siteOrigin, stable: stableRelease.readStable(repoRoot) };
  const agentGuide = (await readFile(path.join(docsRoot, 'agent.md'), 'utf8'))
    .replaceAll('{{stableCli}}', config.stable.cli)
    .replaceAll('{{stableVersion}}', config.stable.version);
  await writeFile(path.join(outputRoot, 'agent.md'), agentGuide);

  const documents = await loadAllDocumentation(docsRoot);
  const showcase = await prepareShowcase({
    repoRoot,
    showcaseRoot,
    showcaseManifestPath,
    canonicalWorkspacePath,
    outputRoot,
  });
  await copyNativeSources(repoRoot, outputRoot, 'showcase');
  const { catalog, stdlibMeta } = await bundleLandingAndStudio({
    repoRoot,
    sourceRoot,
    outputRoot,
    assets,
  });
  const docsByLocale = await buildDocsSearch({
    documents,
    locales: localeRegistry.locales,
    outputRoot,
    assets,
  });

  await renderPages({ assets, catalog, stdlibMeta, config, showcase, documents, docsByLocale });
  await cp(publicRoot, outputRoot, { recursive: true });
  await cp(brandRoot, path.join(outputRoot, 'brand'), { recursive: true });
  buildSkillRelease(outputRoot);
  await writeSiteControlFiles({
    outputRoot,
    siteOrigin,
    locales: localeRegistry.locales,
    documents,
    stableCli: stableRelease.readStable().cli,
  });
  console.log(`ashfox static site built: ${documents.length} docs, ${outputRoot}`);
};

await main();
