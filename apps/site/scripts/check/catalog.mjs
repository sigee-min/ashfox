import { readFile } from 'node:fs/promises';
import path from 'node:path';
import landingCatalog from '../../../../scripts/landing/catalog.js';
import { exists, walk } from './fs.mjs';

import { DOMAIN_IDS, is3dDomain } from '../../../../scripts/landing/domains.js';
const { ASSET_CATALOG } = landingCatalog;

const VALID_STD_DOMAINS = new Set([
  'asset',
  'core',
  'model',
  'sound',
  'sprite',
  'structure',
  'vfx',
  'world',
]);
const VERSION_QUERY_PATTERN = /\?v=[a-f0-9]{12}$/;

const verifyCatalogHref = async (outputRoot, failures, href, label, requireVersion = true) => {
  if (requireVersion && !VERSION_QUERY_PATTERN.test(href)) {
    failures.push(`Missing ?v=<hash> query on catalog ${label}: ${href}`);
  }
  if (!(await exists(path.join(outputRoot, href.split('?')[0])))) {
    failures.push(`Missing compiled catalog ${label}: ${href}`);
  }
};

const checkCatalogEntry = async (entry, outputRoot, actualDomainCounts, failures) => {
  if (!DOMAIN_IDS.includes(entry.domain)) {
    failures.push(`Unknown gallery domain: ${entry.domain}`);
    return;
  }
  actualDomainCounts[entry.domain] = (actualDomainCounts[entry.domain] || 0) + 1;
  const checks = [
    verifyCatalogHref(outputRoot, failures, entry.outputHref, 'output'),
    verifyCatalogHref(outputRoot, failures, entry.downloadHref, 'download'),
    exists(path.join(outputRoot, entry.sourceHref)).then((ok) => {
      if (!ok) failures.push(`Missing catalog source: ${entry.sourceHref}`);
    }),
  ];
  if ('previewHref' in entry) {
    failures.push(`Retired duplicate previewHref present in catalog entry: ${entry.id}`);
  }
  if ('motions' in entry) {
    failures.push(`Retired duplicate motions field present in catalog entry: ${entry.id}`);
  }
  if (entry.thumbHref) {
    if (is3dDomain(entry.domain) && /\.svg(?:\?|$)/iu.test(entry.thumbHref)) {
      failures.push(`Retired SVG fallback thumbnail present for 3D entry: ${entry.id}`);
    }
    checks.push(verifyCatalogHref(outputRoot, failures, entry.thumbHref, 'thumbnail'));
  }
  if (entry.alternateHref !== null) {
    checks.push(verifyCatalogHref(outputRoot, failures, entry.alternateHref, 'alternate'));
  }
  if (entry.alternateWaveHref !== null) {
    checks.push(verifyCatalogHref(outputRoot, failures, entry.alternateWaveHref, 'alternateWave'));
  }
  await Promise.all(checks);
  if (process.env.ASHFOX_BUILD_THUMBS === '1' && is3dDomain(entry.domain) && !entry.thumbHref) {
    failures.push(`Missing rendered WebGL PNG thumbHref for 3D catalog entry: ${entry.id}`);
  }
};

export const checkStdlibEntry = (item, stdSpecifiers, catalogIds, failures) => {
  if (!VALID_STD_DOMAINS.has(item.domain)) {
    failures.push(`Invalid stdlib domain ${item.domain} for ${item.specifier}`);
  }
  if (!item.specifier?.startsWith('std/') || !item.category || !item.module || !item.source) {
    failures.push(`Incomplete stdlib entry: ${item.specifier}`);
  }
  if (!Array.isArray(item.exports) || !Array.isArray(item.params)) {
    failures.push(`Missing exports/params arrays for ${item.specifier}`);
  }
  for (const imp of item.imports || []) {
    if (!stdSpecifiers.has(imp)) {
      failures.push(`Broken stdlib import ${imp} in ${item.specifier}`);
    }
  }
  for (const usedId of item.usedBy || []) {
    if (!catalogIds.has(usedId)) {
      failures.push(`Broken stdlib usedBy id ${usedId} in ${item.specifier}`);
    }
  }
  if (!Array.isArray(item.usedBy) || new Set(item.usedBy).size !== item.usedBy.length) {
    failures.push(`Invalid stdlib usage references: ${item.specifier}`);
  }
};

const checkStdlibCatalog = async (outputRoot, repositoryRoot, catalogEntries, failures) => {
  const stdlibPath = path.join(outputRoot, 'media/catalog/stdlib-catalog.json');
  if (!(await exists(stdlibPath))) {
    failures.push('Missing media/catalog/stdlib-catalog.json');
    return;
  }
  const stdlibEntries = JSON.parse(await readFile(stdlibPath, 'utf8'));
  const stdSourceFiles = (await walk(path.join(repositoryRoot, 'packages/library/std'))).filter(
    (file) => file.endsWith('.ashfox'),
  );
  if (stdlibEntries.length !== stdSourceFiles.length) {
    failures.push(`Expected ${stdSourceFiles.length} stdlib entries, got ${stdlibEntries.length}`);
  }
  const stdSpecifiers = new Set(stdlibEntries.map((item) => item.specifier));
  const catalogIds = new Set(catalogEntries.map((item) => item.id));
  for (const item of stdlibEntries) {
    checkStdlibEntry(item, stdSpecifiers, catalogIds, failures);
  }
};

export const checkCatalogAndStdlib = async (outputRoot, repositoryRoot, failures) => {
  const catalogPath = path.join(outputRoot, 'media/catalog/catalog.json');
  if (!(await exists(catalogPath))) {
    failures.push('Missing media/catalog/catalog.json');
    return;
  }
  const catalogEntries = JSON.parse(await readFile(catalogPath, 'utf8'));
  if (catalogEntries.length !== ASSET_CATALOG.length) {
    failures.push(`Expected ${ASSET_CATALOG.length} catalog entries, got ${catalogEntries.length}`);
  }
  const sources = new Map(ASSET_CATALOG.map((entry) => [entry.id, entry.sourcePath]));
  for (const entry of catalogEntries) {
    if (
      sources.get(entry.id) !== entry.sourcePath ||
      entry.sourceHref !== '/' + path.posix.relative('docs', entry.sourcePath)
    )
      failures.push(`Unexpected catalog source for ${entry.id}`);
    sources.delete(entry.id);
  }
  if (sources.size) failures.push(`Missing catalog entries: ${[...sources.keys()]}`);
  const actualDomainCounts = {};
  await Promise.all(
    catalogEntries.map((entry) =>
      checkCatalogEntry(entry, outputRoot, actualDomainCounts, failures),
    ),
  );
  if (catalogEntries.length !== 35) failures.push('Expected 35 public entries');
  for (const domain of DOMAIN_IDS) {
    const expectedCount = 5;
    if ((actualDomainCounts[domain] || 0) !== expectedCount) {
      failures.push(
        `Expected ${expectedCount} ${domain} catalog entries, got ${actualDomainCounts[domain] || 0}`,
      );
    }
  }
  await checkStdlibCatalog(outputRoot, repositoryRoot, catalogEntries, failures);
};

export const checkStudioRoutesAndSkills = async (outputRoot, failures) => {
  for (const route of ['assets/index.html', 'ko/assets/index.html']) {
    if (!(await exists(path.join(outputRoot, route)))) {
      failures.push(`Missing Asset Studio page: ${route}`);
    }
  }
  for (const skillFile of [
    'skills/ashfox/latest.json',
    'skills/ashfox/ashfox.skill',
    'skills/ashfox/ashfox.zip',
    'skills/ashfox/files/SKILL.md',
  ]) {
    if (!(await exists(path.join(outputRoot, skillFile)))) {
      failures.push(`Missing published skill artifact: ${skillFile}`);
    }
  }
};
