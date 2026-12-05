import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { attribute, exists, shortDigest } from './fs.mjs';

const REQUIRED_LANDING_MARKUP = [
  'class="landing-page"',
  'data-live-model',
  'data-model-motion="wing_display"',
  'data-source-code',
  'id="quick-start"',
  'id="stage"',
  'class="domain-showcase-grid"',
  'class="studio-editorial-bar"',
];

const REQUIRED_STUDIO_MARKUP = [
  'data-studio-app',
  'data-studio-gallery',
  'data-studio-workbench',
  'data-inspector-sprite',
  'data-studio-audio',
  'data-source-tab="stdlib"',
  'data-stage-stdlib',
  'data-stdlib-src="/media/catalog/stdlib-catalog.json?v=',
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
];

const REQUIRED_KO_MARKUP = [
  '<h1>Assets as Code.</h1>',
  'class="hero-voxel-canvas"',
  'id="stage"',
  'id="engines"',
  'id="domains"',
  'id="workflow"',
  '/ko/assets/?domain=model',
  '/ko/assets/?domain=sound',
  'no_disconnected_floating_parts',
];

const VISUAL_MEDIA_PATTERNS = [
  /src="\/media\/catalog\/thumbs\/griffin\.(?:svg|png)\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/thumbs\/tavern\.(?:svg|png)\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/thumbs\/flame-cleave\.(?:svg|png)\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/iron-sword\.png\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/oak-planks\.png\?v=[a-f0-9]{12}"/,
  /src="\/media\/catalog\/claw-hit\.svg\?v=[a-f0-9]{12}"/,
];

const checkStudioFingerprints = async (outputRoot, studioHtml, koreanStudioHtml, failures) => {
  for (const [label, html] of [
    ['EN studio', studioHtml],
    ['KO studio', koreanStudioHtml],
  ]) {
    const stdAttr = html.match(/data-stdlib-src="([^"]+)"/)?.[1];
    const stdPath = path.join(outputRoot, 'media/catalog/stdlib-catalog.json');
    if (!stdAttr || !/^\/media\/catalog\/stdlib-catalog\.json\?v=[a-f0-9]{12}$/.test(stdAttr)) {
      failures.push(`${label} is missing cache-busted data-stdlib-src`);
    } else if (await exists(stdPath)) {
      const digest = shortDigest(await readFile(stdPath));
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
};

const checkHeroFingerprints = async (outputRoot, landingHtml, failures) => {
  for (const [pattern, extension] of [
    [/<script defer src="(\/static\/viewer-[a-f0-9]{12}\.js)"/, 'js'],
    [/data-model-src="(\/static\/griffin-[a-f0-9]{12}\.glb)"/, 'glb'],
  ]) {
    const match = landingHtml.match(pattern);
    if (!match || !(await exists(path.join(outputRoot, match[1])))) {
      failures.push(`Missing content-hashed hero ${extension}`);
    } else {
      const digest = shortDigest(await readFile(path.join(outputRoot, match[1])));
      if (!match[1].endsWith(`-${digest}.${extension}`)) {
        failures.push(`Stale hero ${extension} fingerprint`);
      }
    }
  }
  if (landingHtml.includes('src="/media/landing/hero.js"')) {
    failures.push('Viewer must not reuse the previously cached script URL');
  }
  if (/data-character-player|data-workspace-download|data-showroom-data/u.test(landingHtml)) {
    failures.push('Retired showroom is still published');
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
  await checkStudioFingerprints(outputRoot, studioHtml, koreanStudioHtml, failures);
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
];

const checkAgentAndCopyMarkers = (landingHtml, koreanLandingHtml, landingMessages, failures) => {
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
  checkAgentAndCopyMarkers(landingHtml, koreanLandingHtml, landingMessages, failures);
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
};
