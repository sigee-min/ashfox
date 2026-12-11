import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { siteMessages } from '../src/messages.mjs';
import { defaultLocale, localeRegistry } from '../src/locales.mjs';
import { walk } from './check/fs.mjs';
import { checkRetiredTermsInSources } from './check/retiredTerms.mjs';
import { checkHtmlPages, checkOutputArtifacts } from './check/htmlPages.mjs';
import { checkCatalogAndStdlib, checkStudioRoutesAndSkills } from './check/catalog.mjs';
import { checkHeroAndWorkspaces, checkReadmeShowcase } from './check/showcase.mjs';
import {
  checkLandingAndStudioPages,
  checkLandingCopyAndHeaders,
  checkSetupButtons,
} from './check/landing.mjs';

const landingMessages = siteMessages(defaultLocale);
const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(siteRoot, '../..');
const outputRoot = path.join(siteRoot, 'dist');

const main = async () => {
  const failures = [];
  const htmlFiles = (await walk(outputRoot)).filter((file) => file.endsWith('.html'));
  await checkRetiredTermsInSources(repositoryRoot, failures);
  const indexedCanonicalUrls = await checkHtmlPages(htmlFiles, outputRoot, failures);
  const outputFiles = await walk(outputRoot);
  await checkOutputArtifacts(outputRoot, outputFiles, indexedCanonicalUrls, failures);

  const landingHtml = await readFile(path.join(outputRoot, 'index.html'), 'utf8');
  const studioHtml = await readFile(path.join(outputRoot, 'assets/index.html'), 'utf8');
  const koreanLandingHtml = await readFile(path.join(outputRoot, 'ko/index.html'), 'utf8');
  const koreanStudioHtml = await readFile(path.join(outputRoot, 'ko/assets/index.html'), 'utf8');

  await checkLandingAndStudioPages({
    outputRoot,
    landingHtml,
    koreanLandingHtml,
    studioHtml,
    koreanStudioHtml,
    failures,
  });
  await checkCatalogAndStdlib(outputRoot, repositoryRoot, failures);
  await checkStudioRoutesAndSkills(outputRoot, failures);
  await checkHeroAndWorkspaces({
    siteRoot,
    outputRoot,
    outputFiles,
    landingHtml,
    failures,
  });
  await checkReadmeShowcase(repositoryRoot, failures);
  checkSetupButtons(landingHtml, defaultLocale, failures);
  checkSetupButtons(
    koreanLandingHtml,
    localeRegistry.locales.find((locale) => locale.code === 'ko'),
    failures,
  );
  await checkLandingCopyAndHeaders({
    outputRoot,
    landingHtml,
    koreanLandingHtml,
    landingMessages,
    failures,
  });

  if (failures.length > 0) {
    throw new Error(`Static site validation failed:\n${failures.join('\n')}`);
  }
  console.log(`ashfox static site validation ok: ${htmlFiles.length} pages`);
};

await main();
