import { createRequire } from 'node:module';
import { localeRegistry } from '../src/locales.mjs';
import stableRelease from '../../../scripts/release/stable.js';

const require = createRequire(import.meta.url);
const { buildSkillRelease } = require('../../../scripts/skill/build.js');
import { execFileSync } from 'node:child_process';
import { Script } from 'node:vm';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadAllDocumentation } from '../src/docs.mjs';
import { buildStdlibCatalog } from './stdlib.mjs';
import {
  renderAssetsPage,
  renderDocumentationPage,
  renderLandingPage,
  renderNotFoundPage,
} from '../src/templates/index.mjs';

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
const canonicalWorkspaceRelativePath = 'assets/workspaces/shared-creatures.ashfoxworkspace';

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const assertExactKeys = (value, keys, label) => {
  if (!isRecord(value)) throw new Error(`${label} must be an object.`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.join('|') !== expected.join('|')) {
    throw new Error(`${label} must contain exactly ${expected.join(', ')}.`);
  }
};

const requiredString = (value, label) => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
};

const requiredInteger = (value, label) => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
};

const requiredDigest = (value, label) => {
  const digest = requiredString(value, label);
  if (!/^sha256:[0-9a-f]{64}$/u.test(digest)) {
    throw new Error(`${label} must be a lowercase SHA-256 digest.`);
  }
  return digest;
};

const localMediaName = (value, extension, label) => {
  const fileName = requiredString(value, label);
  if (
    path.basename(fileName) !== fileName ||
    !/^[a-z0-9][a-z0-9_-]*\.[a-z0-9]+$/u.test(fileName) ||
    path.extname(fileName) !== extension
  ) {
    throw new Error(`${label} must name one local ${extension} file.`);
  }
  return fileName;
};

const digestBytes = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const validateShowcaseWorkspace = (workspace) => {
  assertExactKeys(workspace, ['path', 'sha256', 'workspaceHash'], 'Showcase workspace');
  if (workspace.path !== canonicalWorkspaceRelativePath) {
    throw new Error('Showcase manifest must reference the canonical workspace.');
  }
  const workspaceDigest = requiredDigest(workspace.sha256, 'Showcase workspace sha256');
  requiredDigest(workspace.workspaceHash, 'Showcase workspace workspaceHash');
  return workspaceDigest;
};

const validateShowcaseCapture = (capture) => {
  assertExactKeys(
    capture,
    ['fingerprint', 'environment', 'camera', 'width', 'height', 'fps'],
    'Showcase capture',
  );
  if (
    capture.environment !== 'studio' ||
    capture.camera !== 'perspective' ||
    capture.width !== 640 ||
    capture.height !== 360 ||
    capture.fps !== 10
  ) {
    throw new Error('Showcase capture settings do not match the public contract.');
  }
  requiredString(capture.fingerprint, 'Showcase capture fingerprint');
};

const parseShowcaseMotion = (motion, label) => {
  assertExactKeys(
    motion,
    ['name', 'duration', 'artifact', 'sha256', 'byteLength'],
    `${label} motion`,
  );
  if (
    !/^[a-z_]+$/u.test(motion.name) ||
    !Number.isFinite(motion.duration) ||
    motion.duration <= 0
  ) {
    throw new Error('Invalid motion identity');
  }
  return {
    name: motion.name,
    duration: motion.duration,
    artifact: localMediaName(motion.artifact, '.mp4', `${label} motion artifact`),
    sha256: requiredDigest(motion.sha256, `${label} motion sha256`),
    byteLength: requiredInteger(motion.byteLength, `${label} motion byteLength`),
  };
};

const SHOWCASE_ENTRY_KEYS = [
  'packageName',
  'entryName',
  'closureHash',
  'buildKey',
  'productHash',
  'artifact',
  'poster',
  'artifactSha256',
  'posterSha256',
  'detailEnergy',
  'foregroundRatio',
  'byteLength',
  'frameCount',
  'eventCount',
  'motions',
  'video',
];

const parseShowcaseEntry = (entry, index, expectedEntries) => {
  const label = `Showcase entry ${index}`;
  assertExactKeys(entry, SHOWCASE_ENTRY_KEYS, label);
  const packageName = requiredString(entry.packageName, `${label} packageName`);
  const entryName = requiredString(entry.entryName, `${label} entryName`);
  if (`${packageName}/${entryName}` !== expectedEntries[index]) {
    throw new Error(`${label} is not in canonical Griffin/Fox/Goblin order.`);
  }
  assertExactKeys(entry.video, ['artifact', 'sha256', 'byteLength'], `${label} video`);
  return {
    video: {
      artifact: localMediaName(entry.video.artifact, '.mp4', `${label} video artifact`),
      sha256: requiredDigest(entry.video.sha256, `${label} video sha256`),
      byteLength: requiredInteger(entry.video.byteLength, `${label} video byteLength`),
    },
    motions: entry.motions.map((motion) => parseShowcaseMotion(motion, label)),
    packageName,
    entryName,
    closureHash: requiredDigest(entry.closureHash, `${label} closureHash`),
    buildKey: requiredDigest(entry.buildKey, `${label} buildKey`),
    productHash: requiredDigest(entry.productHash, `${label} productHash`),
    artifact: localMediaName(entry.artifact, '.gif', `${label} artifact`),
    poster: localMediaName(entry.poster, '.png', `${label} poster`),
    artifactSha256: requiredDigest(entry.artifactSha256, `${label} artifactSha256`),
    posterSha256: requiredDigest(entry.posterSha256, `${label} posterSha256`),
    detailEnergy: Number.isFinite(entry.detailEnergy) ? entry.detailEnergy : 0,
    foregroundRatio: Number.isFinite(entry.foregroundRatio) ? entry.foregroundRatio : 0,
    byteLength: requiredInteger(entry.byteLength, `${label} byteLength`),
    frameCount: requiredInteger(entry.frameCount, `${label} frameCount`),
    eventCount: requiredInteger(entry.eventCount, `${label} eventCount`),
  };
};

const readShowcase = async () => {
  const manifest = JSON.parse(await readFile(showcaseManifestPath, 'utf8'));
  assertExactKeys(
    manifest,
    ['format', 'version', 'workspace', 'capture', 'entries'],
    'Showcase manifest',
  );
  if (manifest.format !== 'ashfox-showcase' || manifest.version !== 1) {
    throw new Error('Showcase manifest must use ashfox-showcase version 1.');
  }
  const workspaceDigest = validateShowcaseWorkspace(manifest.workspace);
  validateShowcaseCapture(manifest.capture);
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    throw new Error('Showcase manifest must declare generated entries.');
  }
  const expectedEntries = ['models/griffin_boss', 'models/red_fox', 'models/goblin_raider'];
  const entries = manifest.entries.map((entry, index) =>
    parseShowcaseEntry(entry, index, expectedEntries),
  );
  const workspaceBytes = await readFile(canonicalWorkspacePath);
  if (digestBytes(workspaceBytes) !== workspaceDigest) {
    throw new Error('Showcase workspace digest is stale. Regenerate its media.');
  }
  return {
    capture: manifest.capture,
    entries,
  };
};

const hashedAsset = async (sourceName, transform) => {
  const source = await readFile(path.join(sourceRoot, sourceName));
  const bytes = transform ? Buffer.from(transform(source.toString('utf8'))) : source;
  const extension = path.extname(sourceName);
  if (extension === '.js') new Script(bytes.toString('utf8'));
  const name = path.basename(sourceName, extension);
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const outputName = `${name}-${hash}${extension}`;
  await writeFile(path.join(outputRoot, 'static', outputName), bytes);
  return `/static/${outputName}`;
};

const hashedShowcaseMedia = async (fileName, expectedDigest, byteLength) => {
  const bytes = await readFile(path.join(showcaseRoot, fileName));
  const digest = digestBytes(bytes);
  if (digest !== expectedDigest) {
    throw new Error(`Showcase media digest is stale: ${fileName}`);
  }
  if (byteLength !== undefined && bytes.byteLength !== byteLength) {
    throw new Error(`Showcase media byte length is stale: ${fileName}`);
  }
  const extension = path.extname(fileName);
  const name = path.basename(fileName, extension);
  const outputName = `${name}-${digest.slice('sha256:'.length, 19)}${extension}`;
  await writeFile(path.join(outputRoot, 'media', 'showcase', outputName), bytes);
  return `/media/showcase/${outputName}`;
};

const writeRoute = async (route, html) => {
  const relative =
    route === '/' ? 'index.html' : path.join(route.replace(/^\/|\/$/g, ''), 'index.html');
  const destination = path.join(outputRoot, relative);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, html);
};

const escapeXml = (value) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

const sitemap = (routes) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${routes.map((route) => `  <url><loc>${escapeXml(new URL(route, siteOrigin).toString())}</loc></url>`).join('\n')}
</urlset>
`;

execFileSync(process.execPath, [path.join(repoRoot, 'scripts/docs/translations.mjs'), '--check'], {
  cwd: repoRoot,
  stdio: 'inherit',
});
execFileSync(process.execPath, [path.join(repoRoot, 'scripts/docs/build.js')], {
  cwd: repoRoot,
  stdio: 'inherit',
});
await rm(outputRoot, { recursive: true, force: true });
await mkdir(path.join(outputRoot, 'static'), { recursive: true });
await mkdir(path.join(outputRoot, 'media', 'showcase'), { recursive: true });
await mkdir(path.join(outputRoot, 'showcase'), { recursive: true });

const cssBundle = (
  await Promise.all(
    ['tokens.css', 'shell.css', 'landing.css', 'studio.css', 'stdlib.css', 'docs.css'].map((f) =>
      readFile(path.join(sourceRoot, f), 'utf8'),
    ),
  )
).join('\n');
const jsTail = (
  await Promise.all(
    ['landing.js', 'hero-canvas.js', 'docs-client.js'].map((f) =>
      readFile(path.join(sourceRoot, f), 'utf8'),
    ),
  )
).join('\n');
const social = {};
for (const kind of ['landing', 'docs']) {
  const bytes = await readFile(path.join(publicRoot, kind === 'docs' ? 'og-docs.png' : 'og.png'));
  const name = `site-social-${kind}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.png`;
  await writeFile(path.join(outputRoot, 'static', name), bytes);
  social[kind] = `/static/${name}`;
}
const assets = {
  social,
  docsSearch: {},
  css: await hashedAsset('tokens.css', () => cssBundle),
  js: await hashedAsset('site.js', (source) => `${source}\n${jsTail}`),
};
const config = { siteOrigin, stable: stableRelease.readStable(repoRoot) };
const agentGuide = (await readFile(path.join(docsRoot, 'agent.md'), 'utf8'))
  .replaceAll('{{stableCli}}', config.stable.cli)
  .replaceAll('{{stableVersion}}', config.stable.version);
await writeFile(path.join(outputRoot, 'agent.md'), agentGuide);
const documents = await loadAllDocumentation(docsRoot);
const SHOWCASE_SLUG = { griffin_boss: 'griffin', red_fox: 'fox', goblin_raider: 'goblin' };
const generatedShowcase = await readShowcase();
const showcase = {
  capture: generatedShowcase.capture,
  entries: await Promise.all(
    generatedShowcase.entries.map(async (entry) => {
      const slug = SHOWCASE_SLUG[entry.entryName] || entry.entryName;
      return {
        glbHref: `/showcase/${slug}.glb`,
        motions: await Promise.all(
          entry.motions.map(async (motion) => ({
            name: motion.name,
            duration: motion.duration,
            src: await hashedShowcaseMedia(motion.artifact, motion.sha256, motion.byteLength),
          })),
        ),
        packageName: entry.packageName,
        entryName: entry.entryName,
        replayVideoSrc: await hashedShowcaseMedia(
          entry.video.artifact,
          entry.video.sha256,
          entry.video.byteLength,
        ),
        replaySrc: await hashedShowcaseMedia(
          entry.artifact,
          entry.artifactSha256,
          entry.byteLength,
        ),
        posterSrc: await hashedShowcaseMedia(entry.poster, entry.posterSha256),
      };
    }),
  ),
};
for (const entry of generatedShowcase.entries) {
  const slug = SHOWCASE_SLUG[entry.entryName] || entry.entryName;
  await cp(
    path.join(repoRoot, `assets/exports/${slug}/${slug}.glb`),
    path.join(outputRoot, `showcase/${slug}.glb`),
  );
}

// Publish source showcase without generated output or internal model snapshots.
const copyNativeSources = async (relative) => {
  for (const entry of await readdir(path.join(repoRoot, relative), { withFileTypes: true })) {
    const child = path.join(relative, entry.name);
    if (
      entry.isDirectory() &&
      !['dist', 'build', 'exports', '.ashfox', '.ashfox-cache', 'node_modules'].includes(entry.name)
    ) {
      await copyNativeSources(child);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ashfox') || entry.name === '.ashfoxworkspace')
    ) {
      const destination = path.join(outputRoot, child);
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(path.join(repoRoot, child), destination);
    }
  }
};
await copyNativeSources('showcase');
execFileSync(process.execPath, [path.join(repoRoot, 'scripts/landing/build.js')], {
  cwd: repoRoot,
  stdio: 'inherit',
});
for (const [key, file] of [
  ['viewerJs', 'viewer.js'],
  ['heroModel', 'griffin.glb'],
]) {
  const bytes = await readFile(path.join(repoRoot, 'dist/landing', file));
  const name = `${path.basename(file, path.extname(file))}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}${path.extname(file)}`;
  await writeFile(path.join(outputRoot, 'static', name), bytes);
  assets[key] = `/static/${name}`;
}
const landingStudioPath = path.join(repoRoot, 'dist/landing/studio.js');
let studioBytes;
if (existsSync(landingStudioPath)) {
  studioBytes = await readFile(landingStudioPath);
} else {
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
  studioBytes = bundled.outputFiles[0].contents;
}
const studioName = `studio-${createHash('sha256').update(studioBytes).digest('hex').slice(0, 12)}.js`;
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
const stdlibHash = createHash('sha256').update(stdlibBytes).digest('hex').slice(0, 12);
await writeFile(path.join(outputRoot, 'media/catalog/stdlib-catalog.json'), stdlibBytes);
assets.stdlibCatalog = `/media/catalog/stdlib-catalog.json?v=${stdlibHash}`;
const stdlibDomains = { core: 0, model: 0, structure: 0, vfx: 0, sprite: 0, sound: 0 };
for (const mod of stdlibCatalog) {
  stdlibDomains[mod.domain] = (stdlibDomains[mod.domain] || 0) + 1;
}
const stdlibMeta = { total: stdlibCatalog.length, domains: stdlibDomains };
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

const docsByLocale = new Map();
for (const doc of documents) {
  const list = docsByLocale.get(doc.locale.code);
  if (list) list.push(doc);
  else docsByLocale.set(doc.locale.code, [doc]);
}

for (const locale of localeRegistry.locales) {
  const localeDocs = docsByLocale.get(locale.code) ?? [];
  const searchPayload = Buffer.from(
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
  const searchName = `docs-search-${locale.code}-${createHash('sha256').update(searchPayload).digest('hex').slice(0, 12)}.json`;
  await writeFile(path.join(outputRoot, 'static', searchName), searchPayload);
  assets.docsSearch[locale.code] = `/static/${searchName}`;
}

for (const locale of localeRegistry.locales) {
  await writeRoute(
    `${locale.prefix}/`,
    renderLandingPage({ assets, catalog, config, showcase, locale }),
  );
  await writeRoute(
    `${locale.prefix}/assets/`,
    renderAssetsPage({ assets, catalog, stdlib: stdlibMeta, config, locale }),
  );
}
for (const document of documents) {
  await writeRoute(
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
await cp(publicRoot, outputRoot, { recursive: true });
await cp(brandRoot, path.join(outputRoot, 'brand'), { recursive: true });
buildSkillRelease(outputRoot);
await writeFile(
  path.join(outputRoot, '_headers'),
  `/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()

/agent.md
  Content-Type: text/markdown; charset=utf-8
  Cache-Control: public, max-age=0, must-revalidate

/*.html
  Cache-Control: public, max-age=0, must-revalidate

${localeRegistry.locales.map((locale) => `${locale.prefix}/assets/*\n  Cache-Control: public, max-age=0, must-revalidate\n${locale.prefix}/docs/*\n  Cache-Control: public, max-age=0, must-revalidate`).join('\n')}

/static/*
  Cache-Control: public, max-age=31536000, immutable

/brand/*
  Cache-Control: public, max-age=3600, must-revalidate

/og.png
  Cache-Control: public, max-age=86400

/robots.txt
  Cache-Control: public, max-age=3600

/sitemap.xml
  Cache-Control: public, max-age=3600

/media/*
  Cache-Control: public, max-age=604800

/media/catalog/*
  Cache-Control: public, max-age=0, must-revalidate

/media/catalog/*.glb
  Content-Type: model/gltf-binary
  Cache-Control: public, max-age=0, must-revalidate

/media/showcase/*
  Cache-Control: public, max-age=31536000, immutable

/downloads/*
  Cache-Control: public, max-age=0, must-revalidate

/media/guides/*.wav
  Content-Type: audio/wav

/showcase/*.glb
  Content-Type: model/gltf-binary
  Cache-Control: public, max-age=0, must-revalidate

`,
);
await writeFile(
  path.join(outputRoot, '_redirects'),
  `/docs /docs/ 301
/downloads/ashfox-cli.tgz ${stableRelease.readStable().cli} 302
`,
);
await writeFile(
  path.join(outputRoot, 'robots.txt'),
  `User-agent: *
Allow: /

Sitemap: ${siteOrigin}/sitemap.xml
`,
);
await writeFile(
  path.join(outputRoot, 'sitemap.xml'),
  sitemap([
    ...localeRegistry.locales.map((locale) => `${locale.prefix}/`),
    ...localeRegistry.locales.map((locale) => `${locale.prefix}/assets/`),
    ...documents.filter((document) => !document.fallback).map((document) => document.route),
  ]),
);

console.log(`ashfox static site built: ${documents.length} docs, ${outputRoot}`);
