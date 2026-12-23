import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { escapeHtml } from '@ashfox/internal-contracts';
import { siteMessages } from '../../src/messages.mjs';
import { agentGuideUrl } from '../../src/templates/shell.mjs';
import { attribute, exists, shortDigest, walk } from './fs.mjs';

const REQUIRED_LANDING_MARKUP = [
  'class="landing-page"',
  'id="start"',
  'data-times',
  'id="stage"',
  'data-scene="model"',
  'data-scene="structure"',
  'data-scene="world"',
  'data-scene="vfx"',
  'data-scene="sprite"',
  'data-scene="sound"',
  'data-stage-motion="fish"',
  'data-stage-section="interior"',
  'data-stage-progress',
  'class="tok-kw"',
  'id="engines"',
  '/docs/guides/sdk/',
];
const REQUIRED_STUDIO_MARKUP = [
  'data-studio-app',
  'data-studio-gallery',
  'data-studio-stage',
  'data-inspector-sprite',
  'data-studio-audio',
  'data-genre-select',
];
const REQUIRED_KO_MARKUP = [
  '<h1 id="hero-title">Assets as Code.</h1>',
  'id="stage"',
  '/ko/assets/?asset=',
];
const VISUAL_MEDIA_PATTERNS = [
  /data-stage-model="\/media\/catalog\/tideline-heron\.glb\?v=[a-f0-9]{12}"/,
  /data-stage-model="\/media\/catalog\/tidal-observatory\.glb\?v=[a-f0-9]{12}"/,
  /data-stage-model="\/media\/catalog\/worlds\/fantasy-harbor\/window\.world\.json\?v=[a-f0-9]{12}"/,
  /data-stage-model="\/media\/catalog\/spore-bloom\.glb\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/wayfinder-dial\.png\?v=[a-f0-9]{12}"/,
  /data-stage-audio="\/media\/catalog\/evening-marsh\.wav\?v=[a-f0-9]{12}"/,
];

export const checkLandingAndStudioPages = async ({
  outputRoot,
  landingHtml,
  studioHtml,
  koreanStudioHtml,
  failures,
}) => {
  for (const r of REQUIRED_LANDING_MARKUP)
    if (!landingHtml.includes(r)) failures.push(`Landing is missing ${r}`);
  for (const r of REQUIRED_STUDIO_MARKUP) {
    if (!studioHtml.includes(r)) failures.push(`Studio is missing ${r}`);
    if (!koreanStudioHtml.includes(r)) failures.push(`Korean studio is missing ${r}`);
  }
  for (const html of [studioHtml, koreanStudioHtml]) {
    const viewerSrc = html.match(/ data-viewer-src="(\/static\/viewer-[a-f0-9]{12}\.js)"/)?.[1];
    if (!viewerSrc || !(await exists(path.join(outputRoot, viewerSrc))))
      failures.push('Studio must name the content-hashed viewer in data-viewer-src');
    if (/<script[^>]+src="\/static\/viewer-/u.test(html))
      failures.push('Studio must not start the viewer before an asset is opened');
  }
  const studioJs = studioHtml.match(/<script defer src="(\/static\/studio-[a-f0-9]{12}\.js)"/)?.[1];
  if (!studioJs || !(await exists(path.join(outputRoot, studioJs))))
    failures.push('Missing content-hashed studio.js');
  const viewer = landingHtml.match(/data-viewer-src="(\/static\/viewer-[a-f0-9]{12}\.js)"/)?.[1];
  if (!viewer || !(await exists(path.join(outputRoot, viewer))))
    failures.push('Missing content-hashed viewer js');
  else if (!viewer.endsWith(`-${shortDigest(await readFile(path.join(outputRoot, viewer)))}.js`))
    failures.push('Stale viewer js fingerprint');
  if (viewer && landingHtml.split(viewer).length !== 2)
    failures.push('Landing must not load the viewer before a request');
  const stills = new Set(landingHtml.match(/\/landing\/[\w-]+\.webp\?v=[a-f0-9]{12}/g));
  if (stills.size === 0) failures.push('Landing has no still pictures');
  for (const still of stills) {
    const [file, version] = still.split('?v=');
    const bytes = await readFile(path.join(outputRoot, file)).catch(() => null);
    if (!bytes || shortDigest(bytes) !== version) failures.push(`Missing or stale still ${file}`);
  }
  const scriptDir = path.join(outputRoot, 'static');
  for (const file of (await walk(scriptDir)).filter((f) => f.endsWith('.js'))) {
    const src = await readFile(file, 'utf8');
    for (const [, rel] of src.matchAll(/new URL\(["'](\.\/[^"']+)["']/g)) {
      const sibling = path.join(path.dirname(file), rel);
      if (!(await exists(sibling))) {
        failures.push(
          `${path.relative(outputRoot, file)}: missing sibling asset ${path.relative(outputRoot, sibling)}`,
        );
      }
    }
  }
  for (const href of landingHtml.match(
    /\/media\/catalog\/worlds\/[^"?]+\/window\.world\.json\?v=[a-f0-9]{12}/g,
  ) ?? []) {
    const [file, version] = href.split('?v=');
    const filePath = path.join(outputRoot, file);
    if (!(await exists(filePath))) failures.push(`Missing world window ${file}`);
    else if (shortDigest(await readFile(filePath)) !== version)
      failures.push(`Stale world window ${file}`);
  }
  if (/<audio[^>]*autoplay/u.test(landingHtml))
    failures.push('Landing sound must require an explicit play action');
};

export const checkSetupButtons = (landingHtml, locale, failures) => {
  const count = (landingHtml.match(/\sdata-copy-agent-instruction(?:\s|>)/g) ?? []).length;
  const buttons =
    landingHtml.match(/<button(?=[^>]*\sdata-copy-agent-instruction(?:\s|>))[^>]*>/gu) ?? [];
  if (count !== 2 || buttons.length !== 2) {
    failures.push(
      `${locale.code} landing has ${count} agent instruction controls (${buttons.length} buttons), expected 2 buttons`,
    );
  }
  const canonical = landingHtml.match(/<link rel="canonical" href="([^"]+)"/u)?.[1];
  if (!canonical || !URL.canParse(canonical)) {
    failures.push(`${locale.code} landing is missing a valid canonical URL for agent setup`);
    return;
  }
  const instruction = escapeHtml(
    siteMessages(locale).instruction.replace(
      '{agentGuideUrl}',
      agentGuideUrl({ siteOrigin: new URL(canonical).origin }),
    ),
  );
  if (buttons.some((b) => attribute(b, 'data-instruction') !== instruction)) {
    failures.push(
      `${locale.code} landing: every setup button must copy the current agent instruction`,
    );
  }
};

export const checkLandingCopyAndHeaders = async ({
  outputRoot,
  landingHtml,
  koreanLandingHtml,
  landingMessages,
  failures,
}) => {
  if (!landingHtml.includes('id="start"') || !landingHtml.includes('href="/#start"'))
    failures.push('landing must provide a reachable agent setup');
  for (const r of [
    '<h1 id="hero-title">Assets as Code.</h1>',
    landingMessages.heroSubtitle,
    landingMessages.stageTitle,
    landingMessages.enginesTitle,
  ])
    if (!landingHtml.includes(r)) failures.push(`Assets as Code landing is missing ${r}`);
  for (const r of REQUIRED_KO_MARKUP)
    if (!koreanLandingHtml.includes(r)) failures.push(`Korean landing is missing ${r}`);
  for (const p of VISUAL_MEDIA_PATTERNS)
    if (!p.test(landingHtml)) failures.push(`Landing showcase missing versioned media: ${p}`);
  const headers = await readFile(path.join(outputRoot, '_headers'), 'utf8');
  if (
    !/\/media\/\*\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u.test(headers) ||
    /\/media\/\*[\s\S]*?max-age=604800/u.test(headers.split('/media/catalog/*')[0] ?? '')
  ) {
    failures.push(
      '_headers must configure Cache-Control: public, max-age=0, must-revalidate for /media/*',
    );
  }
  for (const [pattern, msg] of [
    [
      /\/static\/basis_transcoder\.js\r?\n\s+!\s*Cache-Control\r?\n\s+Content-Type:\s*text\/javascript;\s*charset=utf-8\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u,
      'MIME and revalidation for /static/basis_transcoder.js',
    ],
    [
      /\/static\/basis_transcoder\.wasm\r?\n\s+!\s*Cache-Control\r?\n\s+Content-Type:\s*application\/wasm\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u,
      'MIME and revalidation for /static/basis_transcoder.wasm',
    ],
    [
      /\/media\/catalog\/\*\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u,
      'Cache-Control for /media/catalog/*',
    ],
    [
      /\/media\/catalog\/\*\.glb\r?\n\s+Content-Type:\s*model\/gltf-binary\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u,
      'Content-Type and revalidation for /media/catalog/*.glb',
    ],
    [
      /\/skills\/ashfox\/\*\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u,
      'Cache-Control for /skills/ashfox/*',
    ],
    [
      /\/skills\/ashfox\/ashfox\.skill\r?\n\s+Content-Type:\s*application\/zip/u,
      'Content-Type for /skills/ashfox/ashfox.skill',
    ],
  ]) {
    if (!pattern.test(headers)) failures.push(`_headers must configure ${msg}`);
  }
  const siteJs = landingHtml.match(/<script type="module" src="([^"]+)"/)?.[1];
  if (!siteJs || !(await exists(path.join(outputRoot, siteJs))))
    failures.push('landing module script is missing');
};
