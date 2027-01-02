import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import stableRelease from '../../../scripts/release/stable.js';
import { loadAllDocumentation } from '../src/docs.mjs';
import { localeRegistry } from '../src/locales.mjs';
import {
  renderAssetsPage,
  renderDocumentationPage,
  renderLandingPage,
  renderNotFoundPage,
} from '../src/templates/index.mjs';
import {
  buildBaseStaticAssets,
  buildDocsSearch,
  buildLandingOutputs,
  bundleLandingAndStudio,
} from './build/assets.mjs';
import { writeRoute, writeSiteControlFiles } from './build/metadata.mjs';
import { copyNativeSources } from './build/showcase.mjs';

const execFileAsync = promisify(execFile);

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(siteRoot, '..', '..');
const docsRoot = path.join(repoRoot, 'docs');
const brandRoot = path.join(repoRoot, 'apps/site/assets/brand');
const sourceRoot = path.join(siteRoot, 'src');
const publicRoot = path.join(siteRoot, 'public');
const outputRoot = path.join(siteRoot, 'dist');
const siteOrigin = 'https://ashfox.io';
const DOCS_DELIVERY_FILES = [
  'ashfox-cli.tgz',
  'starter.zip',
  'showcase.zip',
  'items.zip',
  'game-assets.zip',
  'resource-pack.zip',
  'web-game.zip',
];

const hasCompletePrebuiltDocs = (root) =>
  process.env.ASHFOX_USE_PREBUILT_DOCS === '1' &&
  DOCS_DELIVERY_FILES.every((file) => existsSync(path.join(root, 'dist', 'docs-delivery', file)));

const ensureCliBuilt = () => {
  const cliPath = path.join(repoRoot, 'apps', 'cli', 'dist', 'ashfox.cjs');
  if (existsSync(cliPath)) return;
  execFileSync(process.execPath, [path.join(repoRoot, 'apps', 'cli', 'build.js')], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
};

const runNodeScript = async (scriptRel, args = []) => {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [path.join(repoRoot, scriptRel), ...args],
    {
      cwd: repoRoot,
      env: { ...process.env, ASHFOX_CLI_PREBUILT: '1' },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
};

const renderPages = async ({ assets, catalog, config, documents, docsByLocale }) => {
  await Promise.all([
    ...localeRegistry.locales.flatMap((locale) => [
      writeRoute(
        outputRoot,
        `${locale.prefix}/`,
        renderLandingPage({ assets, catalog, config, locale }),
      ),
      writeRoute(
        outputRoot,
        `${locale.prefix}/assets/`,
        renderAssetsPage({ assets, catalog, config, locale }),
      ),
      // The host serves the nearest 404.html up the path, so /ko/ answers in Korean.
      mkdir(path.join(outputRoot, locale.prefix), { recursive: true }).then(() =>
        writeFile(
          path.join(outputRoot, locale.prefix, '404.html'),
          renderNotFoundPage({ assets, config, locale }),
        ),
      ),
    ]),
    ...documents.map((document) =>
      writeRoute(
        outputRoot,
        document.route,
        renderDocumentationPage({
          assets,
          config,
          document,
          documents: docsByLocale.get(document.locale.code) ?? [],
        }),
      ),
    ),
  ]);
};

const main = async () => {
  const t0 = performance.now();
  const timed = async (name, fn) => {
    const start = performance.now();
    const result = await fn();
    const elapsed = ((performance.now() - start) / 1000).toFixed(2);
    const total = ((performance.now() - t0) / 1000).toFixed(2);
    console.log(`[site:build] ${name}: ${elapsed}s (t=${total}s)`);
    return result;
  };

  ensureCliBuilt();
  await rm(outputRoot, { recursive: true, force: true });
  await Promise.all([
    mkdir(path.join(outputRoot, 'static'), { recursive: true }),
    mkdir(path.join(outputRoot, 'media', 'showcase'), { recursive: true }),
    mkdir(path.join(outputRoot, 'showcase'), { recursive: true }),
  ]);

  const config = { siteOrigin, stable: stableRelease.readStable(repoRoot) };
  const usePrebuiltDocs = hasCompletePrebuiltDocs(repoRoot);
  const [, , , assets, documents] = await Promise.all([
    runNodeScript('scripts/docs/translations.mjs', ['--check']),
    usePrebuiltDocs
      ? Promise.resolve()
      : timed('docs:build', () => runNodeScript('scripts/docs/build.js')),
    timed('buildLandingOutputs', () => buildLandingOutputs(repoRoot)),
    buildBaseStaticAssets({ sourceRoot, outputRoot }),
    loadAllDocumentation(docsRoot),
    copyNativeSources(path.join(repoRoot, 'docs'), outputRoot, 'showcase'),
  ]);

  const [{ catalog }, docsByLocale] = await Promise.all([
    timed('bundleLandingAndStudio', () =>
      bundleLandingAndStudio({ repoRoot, outputRoot, assets, landingBuilt: true }),
    ),
    buildDocsSearch({ documents, locales: localeRegistry.locales, outputRoot, assets }),
  ]);

  await timed('renderAndFinalize', async () => {
    await Promise.all([
      renderPages({ assets, catalog, config, documents, docsByLocale }),
      cp(publicRoot, outputRoot, { recursive: true }),
      cp(brandRoot, path.join(outputRoot, 'brand'), { recursive: true }),
    ]);
    await writeSiteControlFiles({
      outputRoot,
      siteOrigin,
      locales: localeRegistry.locales,
      documents,
      stableCli: config.stable.cli,
    });
  });
  console.log(`ashfox static site built: ${documents.length} docs, ${outputRoot}`);
};

await main();
