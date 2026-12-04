import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { siteMessages } from '../src/messages.mjs';
import { defaultLocale } from '../src/locales.mjs';
const landingMessages = siteMessages(defaultLocale);

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(siteRoot, '../..');
const outputRoot = path.join(siteRoot, 'dist');
const showcaseRoot = path.join(repositoryRoot, 'assets', 'showcase', 'shared-creatures');
const showcaseManifestPath = path.join(showcaseRoot, 'showcase.json');
const canonicalWorkspaceRelativePath = 'assets/workspaces/shared-creatures.ashfoxworkspace';
const canonicalWorkspacePath = path.join(repositoryRoot, canonicalWorkspaceRelativePath);
const griffinGlbRelativePath = 'showcase/griffin.glb';
const griffinGlbSourcePath = path.join(
  repositoryRoot,
  'assets',
  'exports',
  'griffin',
  'griffin.glb',
);

const walk = async (directory) => {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name);
      return entry.isDirectory() ? walk(entryPath) : [entryPath];
    }),
  );
  return nested.flat();
};

const exists = async (target) => {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
};

const digestBytes = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`, 'u'))?.[1] ?? null;

const failures = [];
const htmlFiles = (await walk(outputRoot)).filter((file) => file.endsWith('.html'));
const indexedCanonicalUrls = [];
const retiredAuthoredContractTerms = [
  /\bminecraft-model\b/iu,
  /\bIntent Program\b/u,
  /\bintent-program(?:-v1)?\b/u,
  /\bintentProgram\b/u,
  /\bmodel-v\d+\b/iu,
  /\bsemantic candidate\b/iu,
  /\bsemantic[ _-]+(?:intent|profile|readiness)\b/iu,
  /\bauthoring[ _-]+(?:profile|invariant|readiness)\b/iu,
  /\b(?:AuthoringProfile|authoringProfile)\b/u,
  /\b(?:invalid[._-](?:intent|authoring(?:[._-](?:profile|invariant))?)|pending[._-]source)\b/iu,
  /(?:project|compiler)\/program\/(?:semantic|profile|review|design)\b/iu,
  /\breadiness\/(?:intent|authoring)\b/iu,
  /\bVisual Form Plan\b/iu,
  /project\/program\/design/iu,
  /compiler\/program\/design/iu,
  /\bAuthoredDesignProgram\b/u,
  /\bauthoredDesignProgram\b/u,
  /\bAuthoredDesign\b/u,
  /\bauthoredDesign\b/u,
  /authored\.design/iu,
  /authored-design/iu,
  /authored visual design/iu,
  /authored-visual-design/iu,
  /\bAuthoredModel(?:Source)?\b/u,
  /\bauthoredModel(?:Source)?\b/u,
  /\bauthored model source\b/iu,
  /\bauthored-model\b/iu,
  /\bexplicit-model-source\b/iu,
  /\bauthored\.model\.replace\b/iu,
  /\breplace-authored-model\b/iu,
  /(?:project|compiler)\/program\/model\b/iu,
  /\bmask-ref\b/iu,
  /\b(?:FillRectShadeLike|FillShadeDirection|FILL_SHADE_DIRECTIONS|fillShade|textureFillShade|pixelRectShade|deterministicPixelNoise|stableTextureSeed|pixelTonePalette)\b/iu,
  /\b(?:support host|body relationships|focal meaning|face host|idle mode)\b/iu,
  /\b(?:let ashfox|ashfox) derive (?:ids|pivots|uvs|texture pixels)\b/iu,
];
const retiredAuthoredStatementSyntax = [
  /(^|\n)[ \t]*use\s*\{/u,
  /(^|\n)[ \t]*usage\s*=/u,
  // `pattern blotch` owns texel scale; reject only the retired static form.
  /(^|\n)[ \t]*scale\s*=(?!=)(?![^\n]*tx\b)/iu,
  /(^|\n)[ \t]*symmetry\s*=/u,
  /\bsampling\s*=(?!=)/iu,
  /\btranslate\s*=(?!=)/iu,
  /\brotate\s*=(?!=)/iu,
  /\bstatic\s+scale\s*=(?!=)/iu,
  /(^|\n)[ \t]*animation\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\{/u,
  /\bfn\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\(/iu,
  /(^|\n)[ \t]*macro\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\(/u,
  /(^|\n)[ \t]*call\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\(/u,
  /(^|\n)[ \t]*(?:class|trait|mixin)\s+[A-Za-z_$][A-Za-z0-9_$-]*/u,
  /(^|\n)[ \t]*extends\s+[A-Za-z_$][A-Za-z0-9_$-]*/u,
  /\bbox-uv\s*=(?!=)/iu,
  /\buv-offset\s*=(?!=)/iu,
  /\buv-origin\s*=(?!=)/iu,
  /(^|\n)[ \t]*uv\s*=(?!=)/iu,
  /(^|\n)[ \t]*alpha\s*=(?!=)/iu,
  // Animation `layer` blocks own joint `mask = [...]`; reject only retired mask forms.
  /(^|\n)[ \t]*mask(?:[ \t]+[A-Za-z_$][A-Za-z0-9_$-]*|[ \t]*=(?![ \t]*\[))/u,
  /(^|\n)[ \t]*shade\s*\{/iu,
  /(^|\n)[ \t]*grain\s+clustered\s*\{[^}]*\b(?:scale|density|phase)\s*=(?!=)/isu,
  /(^|\n)[ \t]*amount\s*=(?!=)/iu,
  /(^|\n)[ \t]*colors\s*=/iu,
  // PBR `material`/`chart` blocks own numeric roughness; reject only non-numeric legacy forms.
  /(^|\n)[ \t]*roughness\s*=(?!=)(?![ \t]*[0-9.])/iu,
  /(^|\n)[ \t]*continuity\s*=(?!=)/iu,
  /(^|\n)[ \t]*(?:pixel|rect)\s*\(/u,
  /\b(?:direction|cluster)\s*=(?!=)/iu,
  /(^|\n)[ \t]*(?:shadow|base|light)\s*=\s*#[0-9a-f]{6}\s*;/iu,
  /(^|\n)[ \t]*(?:annotate|assert)\b/iu,
];
const retiredCaptureModeTerms = [
  /\b(?:createResultPng|createAnimatedGif|renderAnimatedGif|resultCaptureFile)\b/u,
  /\bkind\s*[:=]\s*['"](?:result|animation|history)['"]/iu,
  /\b(?:result|animation|history)[ _-]+capture\b/iu,
  /\bcapture[ _-]+(?:result|animation|history)\b/iu,
];

const retiredContractSourceScopes = [
  path.join(repositoryRoot, 'apps/site/src'),
  path.join(repositoryRoot, 'packages/engine-core/src'),
  path.join(repositoryRoot, 'packages/internal-contracts/src'),
  path.join(repositoryRoot, 'docs'),
  path.join(repositoryRoot, 'showcase'),
  path.join(repositoryRoot, 'library/std'),
  path.join(repositoryRoot, 'skills/ashfox'),
];
// Release history records removed contracts; only current guidance is checked.
const retiredContractFiles = [
  path.join(repositoryRoot, 'README.md'),
  path.join(repositoryRoot, '.github/CONTRIBUTING.md'),
  path.join(repositoryRoot, 'config/development-manifest.json'),
  path.join(repositoryRoot, 'config/development-manifest.schema.json'),
];
const retiredSourceFiles = [
  ...(
    await Promise.all(
      retiredContractSourceScopes.map(async (scope) =>
        (await walk(scope)).filter((file) => /\.(?:ashfox|json|md|mjs|js|ts|tsx)$/u.test(file)),
      ),
    )
  ).flat(),
  ...retiredContractFiles,
];
// Model retirement rules do not define the sprite, sound, structure, vfx, or world property grammars.
const isOtherAssetGrammar = (source) =>
  /^ashfox 1(?:\s|\/\/[^\n]*(?:\n|$))+(?:sprite|sound|structure|vfx|world)\b/u.test(
    source.trim(),
  ) ||
  (/^ashfox 1\s+module\b/u.test(source.trim()) &&
    /\bexport\s+(?:mask|material|tile|stamp|prefab|voice|seq|palette|element|emitter|recipe)\b/u.test(
      source,
    ));
const isOtherAssetGrammarFile = (file, source) =>
  isOtherAssetGrammar(source) ||
  /[/\\]language[/\\](?:structures|sprites|sounds|worlds)\.md$/u.test(file);
for (const file of retiredSourceFiles) {
  const source = await readFile(file, 'utf8');
  for (const term of retiredAuthoredContractTerms) {
    if (term.test(source)) {
      failures.push(`${file}: retired authored contract term remains in source`);
    }
  }
  for (const term of retiredCaptureModeTerms) {
    if (term.test(source)) {
      failures.push(`${file}: retired capture mode term remains in source`);
    }
  }
  // These patterns describe authored DSL statements. Restrict them to
  // authored/documentation text so ordinary TypeScript/JavaScript `class`,
  // `extends`, and similar language constructs do not become false positives.
  if (/\.(?:ashfox|md|html|json)$/u.test(file)) {
    const modelStatements = isOtherAssetGrammarFile(file, source)
      ? ''
      : source
          .replace(/```(?:text|ashfox)?\n(ashfox 1[\s\S]*?)```/gu, (block, body) =>
            isOtherAssetGrammar(body) ? '' : block,
          )
          .replace(
            /```(?:ts|typescript|js|javascript|csharp|cs|gdscript|gd|json|sh|bash)\r?\n[\s\S]*?```/gu,
            '',
          );
    for (const term of retiredAuthoredStatementSyntax) {
      if (term.test(modelStatements)) {
        failures.push(`${file}: retired authored statement syntax remains in source`);
      }
    }
  }
}

for (const file of htmlFiles) {
  const html = await readFile(file, 'utf8');
  for (const term of retiredAuthoredContractTerms) {
    if (term.test(html)) {
      failures.push(`${file}: retired authored contract term is published`);
    }
  }
  for (const term of retiredCaptureModeTerms) {
    if (term.test(html)) {
      failures.push(`${file}: retired capture mode term is published`);
    }
  }
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
  const hrefs = [...html.matchAll(/\shref="([^"]+)"/g)].map((match) => match[1]);
  for (const href of hrefs) {
    if (/^(?:https?:|mailto:)/.test(href) || href === '/' || href.startsWith('/?')) {
      continue;
    }
    if (href.startsWith('#')) {
      if (!ids.has(href.slice(1))) {
        failures.push(`${file}: missing local anchor ${href}`);
      }
      continue;
    }
    const [cleanHref, hash] = href.split('#');
    const pathname = cleanHref.split('?')[0];
    if (!pathname.startsWith('/')) continue;
    const target = pathname.endsWith('/')
      ? path.join(outputRoot, pathname, 'index.html')
      : path.join(outputRoot, pathname);
    if (!(await exists(target))) {
      failures.push(`${file}: missing link target ${href}`);
      continue;
    }
    if (hash && target.endsWith('.html')) {
      const targetHtml = await readFile(target, 'utf8');
      if (!targetHtml.includes(`id="${hash}"`)) {
        failures.push(`${file}: missing target anchor ${href}`);
      }
    }
  }
  const sources = [...html.matchAll(/\ssrc="([^"]+)"/g)].map((match) => match[1]);
  for (const source of sources) {
    if (/^(?:https?:|data:)/.test(source)) continue;
    const pathname = source.split(/[?#]/)[0];
    if (!pathname.startsWith('/')) continue;
    if (!(await exists(path.join(outputRoot, pathname)))) {
      failures.push(`${file}: missing source asset ${source}`);
    }
  }
  if (/localhost|127\.0\.0\.1/.test(html)) {
    failures.push(`${file}: local development origin leaked into output`);
  }
  if (/\/gallery\/|\/demos\/|data-agent-demo|data-scroll-story/.test(html)) {
    failures.push(`${file}: retired gallery or demo markup is published`);
  }
  const requiredMetadata = [
    '<meta name="description"',
    '<meta name="robots"',
    '<meta property="og:title"',
    '<meta property="og:description"',
    '<meta property="og:url"',
    '<meta property="og:image"',
    '<meta name="twitter:card"',
    '<link rel="canonical"',
  ];
  const isNotFoundPage = path.basename(file) === '404.html';
  for (const metadata of requiredMetadata) {
    if (!html.includes(metadata)) {
      failures.push(`${file}: missing SEO metadata ${metadata}`);
    }
  }
  if (!isNotFoundPage) {
    const canonical = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
    if (!canonical) failures.push(`${file}: canonical URL is missing`);
    else indexedCanonicalUrls.push(canonical);
  }
}

const outputFiles = await walk(outputRoot);
if (outputFiles.some((file) => file.endsWith('.map'))) {
  failures.push('source maps must not be present in the static site output');
}
for (const required of ['_headers', 'og.png', 'robots.txt', 'sitemap.xml']) {
  if (!(await exists(path.join(outputRoot, required)))) {
    failures.push(`static site output is missing ${required}`);
  }
}
for (const retiredDirectory of ['gallery', 'demos']) {
  try {
    if ((await stat(path.join(outputRoot, retiredDirectory))).isDirectory()) {
      failures.push(`retired ${retiredDirectory} output is still published`);
    }
  } catch {
    // Absence is the required hardcut state.
  }
}

const sitemapPath = path.join(outputRoot, 'sitemap.xml');
if (await exists(sitemapPath)) {
  const sitemap = await readFile(sitemapPath, 'utf8');
  for (const canonical of indexedCanonicalUrls) {
    if (!sitemap.includes(`<loc>${canonical}</loc>`)) {
      failures.push(`sitemap is missing canonical URL ${canonical}`);
    }
  }
  if (sitemap.includes('/gallery/') || sitemap.includes('/demos/')) {
    failures.push('sitemap still publishes retired gallery or demo routes');
  }
}

const landingHtml = await readFile(path.join(outputRoot, 'index.html'), 'utf8');
const showcaseManifest = JSON.parse(await readFile(showcaseManifestPath, 'utf8'));
const expectedShowcaseIdentities = [
  'models/griffin_boss',
  'models/red_fox',
  'models/goblin_raider',
];
const manifestIdentities =
  showcaseManifest.entries?.map((entry) => `${entry.packageName}/${entry.entryName}`) ?? [];
if (
  showcaseManifest.format !== 'ashfox-showcase' ||
  showcaseManifest.version !== 1 ||
  showcaseManifest.workspace?.path !== canonicalWorkspaceRelativePath ||
  manifestIdentities.join('|') !== expectedShowcaseIdentities.join('|')
) {
  failures.push('showcase manifest must describe the canonical Griffin/Fox/Goblin replay set');
}

for (const required of [
  'class="landing-page"',
  'data-live-model',
  'data-model-motion="wing_display"',
  'data-source-code',
  'id="quick-start"',
  'id="stage"',
  'class="domain-showcase-grid"',
  'class="studio-editorial-bar"',
]) {
  if (!landingHtml.includes(required)) failures.push(`Landing is missing ${required}`);
}
const studioHtml = await readFile(path.join(outputRoot, 'assets/index.html'), 'utf8');
const koreanLandingHtml = await readFile(path.join(outputRoot, 'ko/index.html'), 'utf8');
const koreanStudioHtml = await readFile(path.join(outputRoot, 'ko/assets/index.html'), 'utf8');
for (const required of [
  'data-studio-app',
  'data-studio-gallery',
  'data-studio-workbench',
  'data-inspector-sprite',
  'data-studio-audio',
  'data-source-tab="stdlib"',
  'data-stage-stdlib',
  'data-stdlib-src="/media/catalog/stdlib-catalog.json?v=',
]) {
  if (!studioHtml.includes(required)) failures.push(`Studio is missing ${required}`);
}
for (const [label, html] of [
  ['EN studio', studioHtml],
  ['KO studio', koreanStudioHtml],
]) {
  const stdAttr = html.match(/data-stdlib-src="([^"]+)"/)?.[1];
  const stdPath = path.join(outputRoot, 'media/catalog/stdlib-catalog.json');
  if (!stdAttr || !/^\/media\/catalog\/stdlib-catalog\.json\?v=[a-f0-9]{12}$/.test(stdAttr)) {
    failures.push(`${label} is missing cache-busted data-stdlib-src`);
  } else if (await exists(stdPath)) {
    const digest = createHash('sha256')
      .update(await readFile(stdPath))
      .digest('hex')
      .slice(0, 12);
    if (!stdAttr.endsWith(`?v=${digest}`)) {
      failures.push(`${label} has stale stdlib-catalog.json fingerprint`);
    }
  }
}
const studioScriptMatch = studioHtml.match(
  /<script defer src="(\/static\/studio-[a-f0-9]{12}\.js)"/,
);
if (!studioScriptMatch || !(await exists(path.join(outputRoot, studioScriptMatch[1])))) {
  failures.push('Missing content-hashed studio.js');
}
for (const [label, pageHtml] of [
  ['EN landing', landingHtml],
  ['KO landing', koreanLandingHtml],
  ['EN studio', studioHtml],
  ['KO studio', koreanStudioHtml],
]) {
  for (const stale of [
    '31종',
    '31 assets',
    '3D · 4',
    '2D · 12',
    'SFX · 15',
    '15 studio WAVs',
    '2D Material Diff (8)',
  ]) {
    if (pageHtml.includes(stale)) {
      failures.push(`${label} still contains stale copy: ${stale}`);
    }
  }
}
for (const [pattern, extension] of [
  [/<script defer src="(\/static\/viewer-[a-f0-9]{12}\.js)"/, 'js'],
  [/data-model-src="(\/static\/griffin-[a-f0-9]{12}\.glb)"/, 'glb'],
]) {
  const match = landingHtml.match(pattern);
  if (!match || !(await exists(path.join(outputRoot, match[1]))))
    failures.push(`Missing content-hashed hero ${extension}`);
  else {
    const digest = createHash('sha256')
      .update(await readFile(path.join(outputRoot, match[1])))
      .digest('hex')
      .slice(0, 12);
    if (!match[1].endsWith(`-${digest}.${extension}`))
      failures.push(`Stale hero ${extension} fingerprint`);
  }
}
if (landingHtml.includes('src="/media/landing/hero.js"'))
  failures.push('Viewer must not reuse the previously cached script URL');
if (/data-character-player|data-workspace-download|data-showroom-data/u.test(landingHtml))
  failures.push('Retired showroom is still published');
if (/<audio[^>]*autoplay/u.test(landingHtml))
  failures.push('Landing sound must require an explicit play action');
const catalogPath = path.join(outputRoot, 'media/catalog/catalog.json');
if (!(await exists(catalogPath))) {
  failures.push('Missing media/catalog/catalog.json');
} else {
  const catalogEntries = JSON.parse(await readFile(catalogPath, 'utf8'));
  if (catalogEntries.length !== 179) {
    failures.push(`Expected 179 catalog entries, got ${catalogEntries.length}`);
  }
  const expectedDomainCounts = {
    model: 64,
    structure: 15,
    world: 3,
    vfx: 35,
    sprite: 16,
    tile: 5,
    sound: 41,
  };
  const versionQueryPattern = /\?v=[a-f0-9]{12}$/;
  const stripQuery = (href) => href.split('?')[0];
  const verifyCatalogHref = async (href, label, requireVersion = true) => {
    if (requireVersion && !versionQueryPattern.test(href)) {
      failures.push(`Missing ?v=<hash> query on catalog ${label}: ${href}`);
    }
    if (!(await exists(path.join(outputRoot, stripQuery(href))))) {
      failures.push(`Missing compiled catalog ${label}: ${href}`);
    }
  };
  const actualDomainCounts = {};
  for (const entry of catalogEntries) {
    actualDomainCounts[entry.domain] = (actualDomainCounts[entry.domain] || 0) + 1;
    await verifyCatalogHref(entry.outputHref, 'output');
    if (!(await exists(path.join(outputRoot, entry.sourceHref)))) {
      failures.push(`Missing catalog source: ${entry.sourceHref}`);
    }
    if (entry.thumbHref) {
      await verifyCatalogHref(entry.thumbHref, 'thumbnail');
    }
    if (entry.previewHref) {
      await verifyCatalogHref(entry.previewHref, 'preview');
    }
    if (entry.alternateHref !== null) {
      await verifyCatalogHref(entry.alternateHref, 'alternate');
    }
    if (entry.alternateWaveHref !== null) {
      await verifyCatalogHref(entry.alternateWaveHref, 'alternateWave');
    }
    if (['model', 'structure', 'vfx', 'world'].includes(entry.domain) && !entry.thumbHref) {
      failures.push(`Missing thumbHref for 3D/Structure/World/VFX catalog entry: ${entry.id}`);
    }
  }
  for (const [domain, expectedCount] of Object.entries(expectedDomainCounts)) {
    if ((actualDomainCounts[domain] || 0) !== expectedCount) {
      failures.push(
        `Expected ${expectedCount} ${domain} catalog entries, got ${actualDomainCounts[domain] || 0}`,
      );
    }
  }
  const stdlibPath = path.join(outputRoot, 'media/catalog/stdlib-catalog.json');
  if (!(await exists(stdlibPath))) {
    failures.push('Missing media/catalog/stdlib-catalog.json');
  } else {
    const stdlibEntries = JSON.parse(await readFile(stdlibPath, 'utf8'));
    const stdSourceFiles = (await walk(path.join(repositoryRoot, 'library/std'))).filter((file) =>
      file.endsWith('.ashfox'),
    );
    if (stdlibEntries.length !== stdSourceFiles.length) {
      failures.push(
        `Expected ${stdSourceFiles.length} stdlib entries, got ${stdlibEntries.length}`,
      );
    }
    const stdSpecifiers = new Set(stdlibEntries.map((item) => item.specifier));
    const catalogIds = new Set(catalogEntries.map((item) => item.id));
    const validStdDomains = new Set(['core', 'model', 'structure', 'vfx', 'sprite', 'sound']);
    for (const item of stdlibEntries) {
      if (!validStdDomains.has(item.domain)) {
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
      if (!Array.isArray(item.usedBy) || item.usedBy.length < 1) {
        failures.push(`Uncovered stdlib module (usedBy.length === 0): ${item.specifier}`);
      }
    }
  }
}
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
  if (!(await exists(path.join(outputRoot, skillFile))))
    failures.push(`Missing published skill artifact: ${skillFile}`);
}
const heroModel = await readFile(path.join(outputRoot, 'media/catalog/griffin.glb'));
if (heroModel.subarray(0, 4).toString('ascii') !== 'glTF')
  failures.push('Live model must be a real GLB');
const heroJson = JSON.parse(heroModel.subarray(20, 20 + heroModel.readUInt32LE(12)).toString());
for (const name of ['idle', 'wing_display', 'wing_flap']) {
  if (!heroJson.animations?.some((clip) => clip.name === name))
    failures.push(`Missing live motion: ${name}`);
}
if (heroJson.extensionsRequired?.length) failures.push('Landing GLB must use portable encoding');

const canonicalWorkspace = await readFile(canonicalWorkspacePath);
if (digestBytes(canonicalWorkspace) !== showcaseManifest.workspace?.sha256) {
  failures.push('Showcase source receipt is stale');
}
const griffinGlb = await readFile(griffinGlbSourcePath);
const publishedGriffinGlbPath = path.join(outputRoot, griffinGlbRelativePath);
if (!(await exists(publishedGriffinGlbPath))) {
  failures.push('published Griffin GLB is missing');
} else {
  const publishedGriffinGlb = await readFile(publishedGriffinGlbPath);
  if (!publishedGriffinGlb.equals(griffinGlb)) {
    failures.push('published Griffin GLB must be byte-identical and current');
  }
}
const publishedWorkspaceFiles = outputFiles.filter(
  (file) =>
    file.endsWith('.ashfoxworkspace') &&
    file.startsWith(path.join(outputRoot, 'assets/workspaces')),
);
if (publishedWorkspaceFiles.length) failures.push('Internal model snapshots must not be published');
const committedPublicWorkspaces = (await walk(path.join(siteRoot, 'public'))).filter((file) =>
  file.endsWith('.ashfoxworkspace'),
);
if (committedPublicWorkspaces.length !== 0) {
  failures.push('apps/site/public must not own a workspace copy');
}
if (
  !/href="\/media\/catalog\/griffin\.glb\?v=[a-f0-9]{12}"/.test(landingHtml) ||
  !landingHtml.includes('href="/showcase/assets/models/griffin_boss.ashfox"')
) {
  failures.push('Landing must offer the actual model and example source');
}

const rootReadme = await readFile(path.join(repositoryRoot, 'README.md'), 'utf8');
for (const requiredReadmeReference of [
  'assets/showcase/shared-creatures/griffin-build-replay.gif',
  'assets/showcase/shared-creatures/fox-build-replay.gif',
  'assets/showcase/shared-creatures/goblin-build-replay.gif',
  'showcase/assets/models/griffin_boss.ashfox',
  'assets/exports/griffin/griffin.glb',
  'showcase/',
  'https://ashfox.io/#examples',
  'https://ashfox.io/docs/guides/cli/',
]) {
  if (!rootReadme.includes(requiredReadmeReference)) {
    failures.push(`README showcase reference is missing: ${requiredReadmeReference}`);
  }
}
if (!rootReadme.includes(landingMessages.provenance)) {
  failures.push('README must identify the replay as a reconstruction');
}
for (const readmeReplay of [
  'griffin-build-replay.gif',
  'fox-build-replay.gif',
  'goblin-build-replay.gif',
]) {
  if (
    !(await exists(path.join(repositoryRoot, 'assets/showcase/shared-creatures', readmeReplay)))
  ) {
    failures.push(`README replay target is missing: ${readmeReplay}`);
  }
}
if (!(await exists(path.join(repositoryRoot, 'assets/exports/griffin/griffin.glb')))) {
  failures.push('README Griffin GLB target is missing');
}

const agentInstructionControlCount = (
  landingHtml.match(/\sdata-copy-agent-instruction(?:\s|>)/g) ?? []
).length;
if (agentInstructionControlCount !== 1) {
  failures.push(
    `landing has ${agentInstructionControlCount} agent instruction controls, expected 1`,
  );
}
const instructionButtons =
  landingHtml.match(/<button(?=[^>]*\sdata-copy-agent-instruction(?:\s|>))[^>]*>/gu) ?? [];
if (
  instructionButtons.some(
    (button) => attribute(button, 'data-instruction') !== landingMessages.instruction,
  )
) {
  failures.push('every setup button must copy the current agent instruction');
}
if (!landingHtml.includes('id="quick-start"') || !landingHtml.includes('class="hero-start"')) {
  failures.push('landing must provide a reachable source authoring setup');
}
for (const required of [
  '<h1>Assets as Code.</h1>',
  landingMessages.heroSubtitle,
  'class="hero-atmosphere"',
  'class="hero-grid-plane"',
  'class="hero-voxel-canvas"',
  'class="landing-section diff-stage-section"',
  'id="engines"',
  'data-engine-tab="three"',
  'data-engine-tab="unity"',
  'data-engine-tab="godot"',
  'data-engine-tab="unreal"',
  'data-engine-tab="minecraft"',
  'data-copy-engine-code',
  'id="domains"',
  '/assets/?domain=model',
  '/assets/?domain=structure',
  '/assets/?domain=sprite',
  '/assets/?domain=vfx',
  '/assets/?domain=sound',
  'id="workflow"',
  'class="audit-terminal"',
  'no_disconnected_floating_parts',
  'no_overhanging_expression_slots',
  'handheld_grip_alignment',
  'playable_circulation',
  '/docs/language/reference/',
  '/docs/guides/observe/',
  '/docs/guides/sdk/',
  landingMessages.provenance,
]) {
  if (!landingHtml.includes(required))
    failures.push(`Assets as Code landing is missing ${required}`);
}
for (const retiredMarkup of [
  'hero-glow',
  'hero-eyebrow',
  'section-eyebrow',
  'hero-scroll-cue',
  'hero-engine-strip',
  'engine-flag-pill',
  'comparison-table',
  'pillar-badge',
  'proof-spec-badge',
  'data-quickstart-tabs',
  'data-quickstart-tab',
  'data-copy-cli',
  'qs-panel-cli',
  '—',
  ' – ',
]) {
  if (landingHtml.includes(retiredMarkup)) {
    failures.push(`EN landing still contains retired markup or dash: ${retiredMarkup}`);
  }
  if (koreanLandingHtml.includes(retiredMarkup)) {
    failures.push(`KO landing still contains retired markup or dash: ${retiredMarkup}`);
  }
}
for (const requiredKo of [
  '<h1>Assets as Code.</h1>',
  'class="hero-voxel-canvas"',
  'id="stage"',
  'id="engines"',
  'id="domains"',
  'id="workflow"',
  '/ko/assets/?domain=model',
  '/ko/assets/?domain=sound',
  'no_disconnected_floating_parts',
]) {
  if (!koreanLandingHtml.includes(requiredKo))
    failures.push(`Korean landing is missing ${requiredKo}`);
}
for (const visualPattern of [
  /src="\/media\/catalog\/thumbs\/tavern\.png\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/thumbs\/flame-cleave\.png\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/iron-sword\.png\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/oak-planks\.png\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/claw-hit\.svg\?v=[a-f0-9]{12}"/,
]) {
  if (!visualPattern.test(landingHtml)) {
    failures.push(`Five-domain visual showcase missing versioned media: ${visualPattern}`);
  }
}
const headersContent = await readFile(path.join(outputRoot, '_headers'), 'utf8');
if (
  !/\/media\/catalog\/\*\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u.test(
    headersContent,
  )
) {
  failures.push(
    '_headers must configure Cache-Control: public, max-age=0, must-revalidate for /media/catalog/*',
  );
}
if (
  !/\/media\/catalog\/\*\.glb\r?\n\s+Content-Type:\s*model\/gltf-binary\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u.test(
    headersContent,
  )
) {
  failures.push(
    '_headers must configure Content-Type: model/gltf-binary and revalidation for /media/catalog/*.glb',
  );
}
if (
  landingHtml.includes('Browse all 35 assets') ||
  koreanLandingHtml.includes('전체 35종 에셋 보기')
) {
  failures.push('Landing page must not repeat redundant Browse all 35 assets CTAs');
}
const siteScriptSource = landingHtml.match(/<script type="module" src="([^"]+)"/)?.[1];
if (!siteScriptSource) {
  failures.push('landing module script is missing');
} else {
  const siteScript = await readFile(path.join(outputRoot, siteScriptSource), 'utf8');
  if (/landingPlayback|gallery/.test(siteScript)) {
    failures.push('site script still imports retired gallery or demo playback');
  }
}

if (failures.length > 0) {
  throw new Error(`Static site validation failed:\n${failures.join('\n')}`);
}

console.log(`ashfox static site validation ok: ${htmlFiles.length} pages`);
