import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import stableRelease from '../../../scripts/release/stable.js';
import { loadAllDocumentation } from '../src/docs.mjs';
import { localeRegistry } from '../src/locales.mjs';
import { agentGuidePath } from '../src/templates/shell.mjs';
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

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const { buildSkillRelease } = require('../../../scripts/skill/build.js');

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

const renderPages = async ({ assets, catalog, stdlibMeta, config, documents, docsByLocale }) => {
  await Promise.all([
    ...localeRegistry.locales.flatMap((locale) => [
      writeRoute(
        outputRoot,
        `${locale.prefix}/`,
        renderLandingPage({ assets, catalog, config, locale, stdlib: stdlibMeta }),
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
  ensureCliBuilt();
  await rm(outputRoot, { recursive: true, force: true });
  await Promise.all([
    mkdir(path.join(outputRoot, 'static'), { recursive: true }),
    mkdir(path.join(outputRoot, 'media', 'showcase'), { recursive: true }),
    mkdir(path.join(outputRoot, 'showcase'), { recursive: true }),
  ]);

  const config = { siteOrigin, stable: stableRelease.readStable(repoRoot) };
  const usePrebuiltDocs = hasCompletePrebuiltDocs(repoRoot);
  const [, , , assets, documents, agentRaw] = await Promise.all([
    runNodeScript('scripts/docs/translations.mjs', ['--check']),
    usePrebuiltDocs ? Promise.resolve() : runNodeScript('scripts/docs/build.js'),
    buildLandingOutputs(repoRoot),
    buildBaseStaticAssets({ sourceRoot, outputRoot }),
    loadAllDocumentation(docsRoot),
    readFile(path.join(docsRoot, agentGuidePath), 'utf8'),
    copyNativeSources(path.join(repoRoot, 'docs'), outputRoot, 'showcase'),
  ]);
  const agentGuide = stableRelease.interpolateStableDocPlaceholders(agentRaw, config.stable);

  const [{ catalog, stdlibMeta }, docsByLocale] = await Promise.all([
    bundleLandingAndStudio({ repoRoot, outputRoot, assets, landingBuilt: true }),
    buildDocsSearch({ documents, locales: localeRegistry.locales, outputRoot, assets }),
    writeFile(path.join(outputRoot, agentGuidePath), agentGuide),
  ]);

  await Promise.all([
    renderPages({ assets, catalog, stdlibMeta, config, documents, docsByLocale }),
    cp(publicRoot, outputRoot, { recursive: true }),
    cp(brandRoot, path.join(outputRoot, 'brand'), { recursive: true }),
  ]);
  buildSkillRelease(outputRoot);
  await writeSiteControlFiles({
    outputRoot,
    siteOrigin,
    locales: localeRegistry.locales,
    documents,
    stableCli: config.stable.cli,
  });
  console.log(`ashfox static site built: ${documents.length} docs, ${outputRoot}`);
};

await main();
