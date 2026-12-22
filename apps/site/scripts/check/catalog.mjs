import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import landingCatalog from '../../../../scripts/landing/catalog.js';
import { exists, walk } from './fs.mjs';

import { DOMAIN_IDS, galleryDomain, is3dDomain } from '../../../../scripts/landing/domains.js';
import workspaces from '../../../../scripts/landing/workspaces.js';
const require = createRequire(import.meta.url);
const {
  WORLD_PART_MAX_BYTES,
  WORLD_TERRAIN_ARRAYS_FILE,
  validateTerrainArraysDescriptor,
  validateWorldDelivery,
} = require('../../../../packages/library/sdk/spec/worldDelivery.ts');
const { captions } = landingCatalog;
const { listShowcaseWorkspaces } = workspaces;
const PACKAGE_DOMAINS = {
  models: 'model',
  structures: 'structure',
  worlds: 'world',
  vfx: 'vfx',
  sounds: 'sound',
  sprites: 'sprite',
};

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

const checkWorldDelivery = async (entry, outputRoot, failures) => {
  if (entry.downloadHref !== undefined) {
    failures.push(`World catalog entry must not expose downloadHref: ${entry.id}`);
  }
  if (!entry.deliveryHref) {
    failures.push(`World catalog entry missing deliveryHref: ${entry.id}`);
    return;
  }
  await verifyCatalogHref(outputRoot, failures, entry.deliveryHref, 'delivery');
  const deliveryPath = path.join(outputRoot, entry.deliveryHref.split('?')[0]);
  if (!(await exists(deliveryPath))) return;
  let inventory;
  try {
    inventory = validateWorldDelivery(JSON.parse(await readFile(deliveryPath, 'utf8')), {
      expectedId: entry.id,
    });
  } catch (err) {
    failures.push(`Invalid world delivery for ${entry.id}: ${err.message}`);
    return;
  }
  const deliveryRel = entry.deliveryHref.split('?')[0];
  const worldDirRel = path.posix.dirname(deliveryRel);
  const worldDir = path.join(outputRoot, worldDirRel);
  if (await exists(`${worldDir}.zip`)) {
    failures.push(`Forbidden monolithic world ZIP present: ${worldDirRel}.zip`);
  }
  for (const file of await walk(worldDir)) {
    const info = await stat(file);
    if (info.size > WORLD_PART_MAX_BYTES) {
      failures.push(`Unsplit world file exceeds 16 MiB part cap (${info.size} B): ${file}`);
    }
  }
  const checkTarget = async (relPath, expectedSize, label) => {
    const href = path.posix.join(worldDirRel, relPath);
    await verifyCatalogHref(outputRoot, failures, href, label, false);
    const target = path.join(outputRoot, href);
    if (!(await exists(target))) return;
    const actual = (await stat(target)).size;
    if (actual !== expectedSize) {
      failures.push(`World delivery size mismatch for ${label}: ${actual} !== ${expectedSize}`);
    }
  };
  await Promise.all(
    inventory.files.flatMap((file) =>
      file.parts
        ? file.parts.map((p, i) => checkTarget(p.path, p.size, `${file.path}[${i}]`))
        : [checkTarget(file.path, file.size, file.path)],
    ),
  );
  const terrainPath = path.join(worldDir, WORLD_TERRAIN_ARRAYS_FILE);
  if (await exists(terrainPath)) {
    try {
      const desc = validateTerrainArraysDescriptor(JSON.parse(await readFile(terrainPath, 'utf8')));
      const byPath = new Map(inventory.files.map((file) => [file.path, file]));
      for (const slot of desc.slots) {
        const rec = byPath.get(slot.path);
        if (!rec) {
          failures.push(`Terrain array slot missing from delivery.json: ${slot.path}`);
        } else if (rec.size !== slot.size || rec.sha256 !== slot.sha256) {
          failures.push(`Terrain array slot mismatch in delivery.json: ${slot.path}`);
        }
        const srcRec = byPath.get(slot.sourcePath);
        if (!srcRec) {
          failures.push(`Terrain array source missing from delivery.json: ${slot.sourcePath}`);
        } else if (srcRec.sha256 !== slot.sourceSha256) {
          failures.push(`Terrain array source mismatch in delivery.json: ${slot.sourcePath}`);
        }
      }
    } catch (err) {
      failures.push(`Invalid terrain arrays descriptor for ${entry.id}: ${err.message}`);
    }
  }
};

const checkCatalogEntry = async (entry, outputRoot, actualDomainCounts, failures) => {
  if (!DOMAIN_IDS.includes(entry.domain)) {
    failures.push(`Unknown catalog domain: ${entry.domain}`);
    return;
  }
  actualDomainCounts[entry.domain] = (actualDomainCounts[entry.domain] || 0) + 1;
  const checks = [
    verifyCatalogHref(outputRoot, failures, entry.outputHref, 'output'),
    entry.domain === 'world'
      ? checkWorldDelivery(entry, outputRoot, failures)
      : verifyCatalogHref(outputRoot, failures, entry.downloadHref, 'download'),
    exists(path.join(outputRoot, entry.sourceHref)).then(
      (ok) => ok || failures.push(`Missing catalog source: ${entry.sourceHref}`),
    ),
    ...(entry.thumbHref
      ? [verifyCatalogHref(outputRoot, failures, entry.thumbHref, 'thumbnail')]
      : []),
    ...(entry.alternateHref !== null
      ? [verifyCatalogHref(outputRoot, failures, entry.alternateHref, 'alternate')]
      : []),
    ...(entry.alternateWaveHref !== null
      ? [verifyCatalogHref(outputRoot, failures, entry.alternateWaveHref, 'alternateWave')]
      : []),
  ];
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

const collectExpectedExports = async (repositoryRoot, failures) => {
  const expected = new Map();
  for (const relative of listShowcaseWorkspaces(repositoryRoot)) {
    const ws = JSON.parse(await readFile(path.join(repositoryRoot, relative), 'utf8'));
    const wsDir = path.posix.dirname(relative);
    const packages = new Map((ws.packages || []).map((pkg) => [pkg.name, pkg]));
    for (const exp of ws.exports || []) {
      if (expected.has(exp.name)) {
        failures.push(`Duplicate showcase workspace export: ${exp.name}`);
        continue;
      }
      const pkg = packages.get(exp.entry?.packageName);
      const entry = pkg?.manifest?.entries?.find((item) => item.name === exp.entry.entryName);
      const baseDomain = PACKAGE_DOMAINS[pkg?.name];
      if (!pkg || !entry || !baseDomain) {
        failures.push(`Unresolvable showcase export ${exp.name} in ${relative}`);
        continue;
      }
      const sourcePath = path.posix.join(wsDir, pkg.root, entry.path);
      let domain = baseDomain;
      if (baseDomain === 'sprite') {
        const src = await readFile(path.join(repositoryRoot, sourcePath), 'utf8');
        if (/\bprofile\s*=\s*tile\s*;/u.test(src)) domain = 'tile';
      }
      const stem = exp.name.replaceAll('_', '-');
      const { format } = galleryDomain(domain);
      const outputPath =
        format === 'world'
          ? `/media/catalog/worlds/${stem}/${exp.name}.world.json`
          : `/media/catalog/${stem}.${format}`;
      expected.set(exp.name, {
        id: exp.name,
        domain,
        sourcePath,
        sourceHref: '/' + path.posix.relative('docs', sourcePath),
        outputPath,
      });
    }
  }
  return expected;
};

const readCaptionIds = async (repositoryRoot, failures) => {
  const src = await readFile(path.join(repositoryRoot, 'scripts/landing/catalog.js'), 'utf8');
  const block = src.match(/const captions = \{([\s\S]*?)\n\};/u)?.[1] ?? '';
  const ids = [...block.matchAll(/^ {2}([A-Za-z_][A-Za-z0-9_]*)\s*:/gmu)].map((m) => m[1]);
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) failures.push(`Duplicate caption in catalog.js: ${id}`);
    seen.add(id);
  }
  for (const id of Object.keys(captions)) {
    if (!seen.has(id)) failures.push(`Unparsed caption in catalog.js: ${id}`);
  }
  return seen;
};

export const checkCatalogAndStdlib = async (outputRoot, repositoryRoot, failures) => {
  const catalogPath = path.join(outputRoot, 'media/catalog/catalog.json');
  if (!(await exists(catalogPath))) {
    failures.push('Missing media/catalog/catalog.json');
    return;
  }
  const catalogEntries = JSON.parse(await readFile(catalogPath, 'utf8'));
  const expected = await collectExpectedExports(repositoryRoot, failures);
  const captionIds = await readCaptionIds(repositoryRoot, failures);
  if (catalogEntries.length !== expected.size) {
    failures.push(`Expected ${expected.size} catalog entries, got ${catalogEntries.length}`);
  }
  const seenIds = new Set();
  for (const entry of catalogEntries) {
    if (seenIds.has(entry.id)) failures.push(`Duplicate catalog entry: ${entry.id}`);
    seenIds.add(entry.id);
    const exp = expected.get(entry.id);
    if (!exp) {
      failures.push(`Unexpected catalog entry not in workspace exports: ${entry.id}`);
      continue;
    }
    if (
      entry.domain !== exp.domain ||
      entry.sourcePath !== exp.sourcePath ||
      entry.sourceHref !== exp.sourceHref ||
      entry.outputHref?.split('?')[0] !== exp.outputPath
    ) {
      failures.push(
        `Catalog mismatch for ${entry.id}: domain/source/output diverged from workspace`,
      );
    }
  }
  for (const id of expected.keys()) {
    if (!seenIds.has(id)) failures.push(`Missing catalog entry for export: ${id}`);
    if (!captionIds.has(id) || !Object.hasOwn(captions, id)) {
      failures.push(`Missing caption in catalog.js for export: ${id}`);
    }
  }
  for (const id of captionIds) {
    if (!expected.has(id)) failures.push(`Orphan caption in catalog.js: ${id}`);
  }
  const actualDomainCounts = {};
  await Promise.all(
    catalogEntries.map((entry) =>
      checkCatalogEntry(entry, outputRoot, actualDomainCounts, failures),
    ),
  );
  for (const domain of DOMAIN_IDS) {
    const count = actualDomainCounts[domain] || 0;
    if (domain === 'world' ? count !== 1 : count < 1) {
      failures.push(`Expected ${domain === 'world' ? 1 : '>=1'} ${domain} entries, got ${count}`);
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
