import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { escapeHtml } from '@ashfox/internal-contracts';
import { siteMessages } from '../../src/messages.mjs';
import { agentGuideUrl } from '../../src/templates/shell.mjs';
import { attribute, exists, shortDigest } from './fs.mjs';

const REQUIRED_LANDING_MARKUP = [
  'class="landing-page"',
  'id="start"',
  'data-hero-world',
  'data-world-src="/media/catalog/worlds/aethelgard-openworld/window.world.json?v=',
  'data-world-structures=',
  'id="stage"',
  'data-scene="model"',
  'data-scene="structure"',
  'data-scene="world"',
  'data-scene="vfx"',
  'data-scene="sprite"',
  'data-scene="sound"',
  'data-stage-motion="mounted_gallop"',
  'data-stage-section="interior"',
  'data-scene-typed',
  'data-scene-progress',
  'class="tok-kw"',
  'id="how"',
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

const STALE_COPY = [
  '31종',
  '31 assets',
  '3D · 4',
  '2D · 12',
  'SFX · 15',
  '15 studio WAVs',
  '2D Material Diff (8)',
];

const RETIRED_MARKUP = [
  'hero-glow',
  'hero-eyebrow',
  'section-eyebrow',
  'hero-voxel-canvas',
  'diff-workbench',
  'audit-terminal',
  'data-live-model',
  'data-stage-tab',
  'how-agents',
  'id="quick-start"',
  'voxel games',
  '—',
  ' – ',
];

const REQUIRED_KO_MARKUP = [
  '<h1 id="hero-title">Assets as Code.</h1>',
  'id="stage"',
  '/ko/assets/?asset=',
];

const VISUAL_MEDIA_PATTERNS = [
  /data-stage-model="\/media\/catalog\/goblin-wolf-rider\.glb\?v=[a-f0-9]{12}"/,
  /data-stage-model="\/media\/catalog\/tavern\.glb\?v=[a-f0-9]{12}"/,
  /data-stage-model="\/media\/catalog\/worlds\/thornhold-basin\/window\.world\.json\?v=[a-f0-9]{12}"/,
  /data-stage-model="\/media\/catalog\/flame-cleave\.glb\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/heater-shield\.png\?v=[a-f0-9]{12}"/,
  /data-stage-audio="\/media\/catalog\/day-theme\.wav\?v=[a-f0-9]{12}"/,
];

const checkStudioFingerprints = async (outputRoot, studioHtml, failures) => {
  const studioScriptMatch = studioHtml.match(
    /<script defer src="(\/static\/studio-[a-f0-9]{12}\.js)"/,
  );
  if (!studioScriptMatch || !(await exists(path.join(outputRoot, studioScriptMatch[1])))) {
    failures.push('Missing content-hashed studio.js');
  }
};

const checkHeroFingerprints = async (outputRoot, landingHtml, failures) => {
  const viewer = landingHtml.match(/<script defer src="(\/static\/viewer-[a-f0-9]{12}\.js)"/)?.[1];
  if (!viewer || !(await exists(path.join(outputRoot, viewer)))) {
    failures.push('Missing content-hashed viewer js');
  } else if (
    !viewer.endsWith(`-${shortDigest(await readFile(path.join(outputRoot, viewer)))}.js`)
  ) {
    failures.push('Stale viewer js fingerprint');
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
  if (/<audio[^>]*autoplay/u.test(landingHtml)) {
    failures.push('Landing sound must require an explicit play action');
  }
};

export const checkLandingAndStudioPages = async ({
  outputRoot,
  landingHtml,
  koreanLandingHtml,
  studioHtml,
  koreanStudioHtml,
  failures,
}) => {
  for (const required of REQUIRED_LANDING_MARKUP) {
    if (!landingHtml.includes(required)) failures.push(`Landing is missing ${required}`);
  }
  for (const required of REQUIRED_STUDIO_MARKUP) {
    if (!studioHtml.includes(required)) failures.push(`Studio is missing ${required}`);
  }
  for (const retired of ['data-source-tab', 'data-stdlib', 'data-stage-stdlib']) {
    if (studioHtml.includes(retired)) failures.push(`Studio still renders ${retired}`);
  }
  await checkStudioFingerprints(outputRoot, studioHtml, failures);
  for (const [label, pageHtml] of [
    ['EN landing', landingHtml],
    ['KO landing', koreanLandingHtml],
    ['EN studio', studioHtml],
    ['KO studio', koreanStudioHtml],
  ]) {
    for (const stale of STALE_COPY) {
      if (pageHtml.includes(stale)) failures.push(`${label} still contains stale copy: ${stale}`);
    }
  }
  await checkHeroFingerprints(outputRoot, landingHtml, failures);
};

const requiredAssetsAsCodeMarkers = (landingMessages) => [
  '<h1 id="hero-title">Assets as Code.</h1>',
  landingMessages.heroSubtitle,
  landingMessages.howTitle,
  landingMessages.enginesTitle,
];

export const checkSetupButtons = (landingHtml, locale, failures) => {
  const agentInstructionControlCount = (
    landingHtml.match(/\sdata-copy-agent-instruction(?:\s|>)/g) ?? []
  ).length;
  const instructionButtons =
    landingHtml.match(/<button(?=[^>]*\sdata-copy-agent-instruction(?:\s|>))[^>]*>/gu) ?? [];
  // One copy control in the hero and one in the closing call to action.
  if (agentInstructionControlCount !== 2 || instructionButtons.length !== 2) {
    failures.push(
      `${locale.code} landing has ${agentInstructionControlCount} agent instruction controls (${instructionButtons.length} buttons), expected 2 buttons`,
    );
  }
  // The page canonical URL records the configured deployment origin independently of the buttons.
  const canonical = landingHtml.match(/<link rel="canonical" href="([^"]+)"/u)?.[1];
  if (!canonical || !URL.canParse(canonical)) {
    failures.push(`${locale.code} landing is missing a valid canonical URL for agent setup`);
    return;
  }
  const guide = agentGuideUrl({ siteOrigin: new URL(canonical).origin });
  const instruction = escapeHtml(
    siteMessages(locale).instruction.replace('{agentGuideUrl}', guide),
  );
  if (instructionButtons.some((button) => attribute(button, 'data-instruction') !== instruction)) {
    failures.push(
      `${locale.code} landing: every setup button must copy the current agent instruction`,
    );
  }
};

const checkLandingCopyMarkers = (landingHtml, koreanLandingHtml, landingMessages, failures) => {
  if (!landingHtml.includes('id="start"') || !landingHtml.includes('href="/#start"')) {
    failures.push('landing must provide a reachable agent setup');
  }
  for (const required of requiredAssetsAsCodeMarkers(landingMessages)) {
    if (!landingHtml.includes(required)) {
      failures.push(`Assets as Code landing is missing ${required}`);
    }
  }
  for (const retiredMarkup of RETIRED_MARKUP) {
    if (landingHtml.includes(retiredMarkup)) {
      failures.push(`EN landing still contains retired markup or dash: ${retiredMarkup}`);
    }
    if (koreanLandingHtml.includes(retiredMarkup)) {
      failures.push(`KO landing still contains retired markup or dash: ${retiredMarkup}`);
    }
  }
};

export const checkLandingCopyAndHeaders = async ({
  outputRoot,
  landingHtml,
  koreanLandingHtml,
  landingMessages,
  failures,
}) => {
  checkLandingCopyMarkers(landingHtml, koreanLandingHtml, landingMessages, failures);
  for (const requiredKo of REQUIRED_KO_MARKUP) {
    if (!koreanLandingHtml.includes(requiredKo)) {
      failures.push(`Korean landing is missing ${requiredKo}`);
    }
  }
  for (const visualPattern of VISUAL_MEDIA_PATTERNS) {
    if (!visualPattern.test(landingHtml)) {
      failures.push(`Five-domain visual showcase missing versioned media: ${visualPattern}`);
    }
  }
  const headersContent = await readFile(path.join(outputRoot, '_headers'), 'utf8');
  if (
    !/\/media\/\*\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u.test(
      headersContent,
    ) ||
    /\/media\/\*[\s\S]*?max-age=604800/u.test(headersContent.split('/media/catalog/*')[0] ?? '')
  ) {
    failures.push(
      '_headers must configure Cache-Control: public, max-age=0, must-revalidate for /media/*',
    );
  }
  for (const [pattern, message] of [
    [
      /\/media\/catalog\/\*\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u,
      '_headers must configure Cache-Control: public, max-age=0, must-revalidate for /media/catalog/*',
    ],
    [
      /\/media\/catalog\/\*\.glb\r?\n\s+Content-Type:\s*model\/gltf-binary\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u,
      '_headers must configure Content-Type: model/gltf-binary and revalidation for /media/catalog/*.glb',
    ],
    [
      /\/skills\/ashfox\/\*\r?\n\s+Cache-Control:\s*public,\s*max-age=0,\s*must-revalidate/u,
      '_headers must configure Cache-Control: public, max-age=0, must-revalidate for /skills/ashfox/*',
    ],
    [
      /\/skills\/ashfox\/ashfox\.skill\r?\n\s+Content-Type:\s*application\/zip/u,
      '_headers must configure Content-Type: application/zip for /skills/ashfox/ashfox.skill',
    ],
  ]) {
    if (!pattern.test(headersContent)) {
      failures.push(message);
    }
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
};
