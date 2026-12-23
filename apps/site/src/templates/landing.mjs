import { escapeHtml } from '@ashfox/internal-contracts';
import { readFileSync } from 'node:fs';
import { defaultLocale, localeRegistry } from '../locales.mjs';
import { siteMessages } from '../messages.mjs';
import { highlightAshfox } from '../studio/highlight.js';
import { previewHref, PREVIEW_SIZES } from '../studio/previews.js';
import { ENGINE_TARGETS, HERO_TIMES, HERO_WORLD, WORKBENCH } from './landingData.mjs';
import { absoluteUrl, agentGuideUrl, githubUrl, pageShell } from './shell.mjs';

const repoRoot = new URL('../../../../', import.meta.url);
const readSource = (sourcePath) => readFileSync(new URL(sourcePath, repoRoot), 'utf8').trimEnd();
const readRecord = (file) =>
  JSON.parse(readFileSync(new URL(`../../public/${file}`, import.meta.url), 'utf8'));
/** The records of scripts/captureLanding.mjs and scripts/previews.mjs: how every still was taken. */
const { shots } = readRecord('landing/capture.json');
const { stills: previews } = readRecord('assets-previews/previews.json');
const sizeAttrs = ([width, height]) => `width="${width}" height="${height}"`;
const still = (name) => {
  const { files, size, pose } = shots[name];
  const urls = Object.entries(files).map(([width, { sha256 }]) => [
    `/landing/${name}-${width}.webp?v=${sha256.slice(0, 12)}`,
    width,
  ]);
  return {
    src: urls.at(-1)[0],
    srcset: urls.map(([url, width]) => `${url} ${width}w`).join(', '),
    size: sizeAttrs(size),
    pose,
  };
};
/** The camera of a preview still, so that the 3D view of a world starts on the same picture. */
const previewPose = ({ id }) =>
  ['at', 'target'].map((name) =>
    previews[id].view
      .match(new RegExp(`\\b${name} = \\(([^)]+)\\)`, 'u'))[1]
      .split(',')
      .map(Number),
  );

const assetHref = (locale, entry) =>
  `${locale.prefix}/assets/?asset=${encodeURIComponent(entry.id)}`;
const localized = (value, locale) => value?.[locale.code] || value?.en || '';

const renderPrompt = (t, extra = '') => `
  <div class="prompt">
    <code class="prompt-text">${t('instruction')}</code>
    <div class="prompt-row">
      <button type="button" class="button button-primary" data-copy-agent-instruction data-instruction="${t('instruction')}">
        <span data-copy-state data-default-state="${t('copyPrompt')}" data-copied-state="${t('copied')}">${t('copyPrompt')}</span>
      </button>
      <p class="prompt-hint" data-copy-feedback data-default-feedback="${t('pasteInstruction')}" role="status">${t('pasteInstruction')}</p>${extra}
    </div>
  </div>`;

/** One button opens, cancels, closes and retries the 3D view, so focus never has to move. */
const renderStageControl = (t) => `
  <div class="stage-control">
    <button type="button" class="button button-ghost" data-stage-toggle data-idle="${t('open3d')}" data-loading="${t('cancel3d')}" data-ready="${t('close3d')}" data-failed="${t('retry')}">${t('open3d')}</button>
    <progress class="stage-progress" data-stage-progress max="1" value="0" aria-label="${t('loading3d')}" hidden></progress>
    <p class="stage-note" data-stage-note data-loading="${t('loading3d')}" data-ready="${t('ready3d')}" data-failed="${t('failed3d')}" role="status"></p>
  </div>`;

const stageHostAttrs = (src, domain, { clip, structures } = {}, pose, phonePose) =>
  [
    `class="stage-3d" data-stage-model="${escapeHtml(src)}" data-stage-domain="${domain}"`,
    clip && `data-stage-motion="${escapeHtml(clip)}"`,
    pose && `data-stage-pose="${JSON.stringify(pose)}"`,
    phonePose && `data-stage-phone-pose="${JSON.stringify(phonePose)}"`,
    structures && `data-world-structures="${escapeHtml(JSON.stringify(structures))}"`,
  ]
    .filter(Boolean)
    .join(' ');

const renderHarbor = (t, time, extra = '') => {
  const [wide, phone] = [still(`harbor-wide-${time}`), still(`harbor-phone-${time}`)];
  return `<picture><source media="(max-width: 720px)" srcset="${phone.srcset}" sizes="100vw"><img src="${wide.src}" srcset="${wide.srcset}" sizes="max(100vw, 1000px)" ${wide.size} alt="${t('harborAlt')}" decoding="async"${extra}></picture>`;
};

const renderTimes = (t) => `
  <fieldset class="times" data-times>
    <legend>${t('timeLabel')}</legend>
    ${HERO_TIMES.map(({ id, label }) => {
      const [wide, phone] = [still(`harbor-wide-${id}`), still(`harbor-phone-${id}`)];
      return `<label class="time time-${id}"><input type="radio" name="time" value="${id}" data-wide="${wide.srcset}" data-phone="${phone.srcset}"${id === 'day' ? ' checked' : ''}><span>${t(label)}</span></label>`;
    }).join('')}
  </fieldset>`;

const renderHero = (t, assets, world) => `
  <section class="hero" id="start" aria-labelledby="hero-title" data-stage data-phase="idle">
    <div class="hero-scene">
      <div class="hero-copy">
        <h1 id="hero-title">${t('heroTitle')}</h1>
        <p class="hero-lede">${t('heroSubtitle')}</p>
      </div>
      <div ${stageHostAttrs(assets.worldWindows?.[HERO_WORLD.id] ?? '', 'world', world, still('harbor-wide-day').pose, still('harbor-phone-day').pose)}>${renderHarbor(t, 'day', ' fetchpriority="high" data-harbor')}</div>
    </div>
    <div class="hero-quay">
      ${renderPrompt(t)}
      <div class="hero-look">${renderTimes(t)}${renderStageControl(t)}</div>
    </div>
  </section>`;

/** Finds the one source line that contains `text`; the page never shows a line that is gone. */
const findLine = (lines, text, sourcePath) => {
  const hits = lines.flatMap((line, index) => (line.includes(text) ? [index] : []));
  if (hits.length !== 1)
    throw new Error(`${sourcePath}: "${text}" names ${hits.length} lines, expected 1`);
  return hits[0];
};

const readExcerpt = ({ kind, excerpt, marks }, sourcePath) => {
  const source = readSource(sourcePath);
  const lines = source.split('\n');
  const html = highlightAshfox(source).split('\n');
  const marked = [...new Set(marks.map(({ line }) => findLine(lines, line, sourcePath)))].sort(
    (a, b) => a - b,
  );
  const numberOf = (index) => marked.indexOf(index) + 1;
  const shown = new Set();
  const code = excerpt
    .map(([text, count]) => {
      const start = findLine(lines, text, sourcePath);
      const indent = lines[start].search(/\S/u);
      return Array.from({ length: count }, (_, offset) => {
        const index = start + offset;
        shown.add(index);
        const line = html[index].replace(
          new RegExp(`(<span class="code-line"[^>]*>) {0,${indent}}`, 'u'),
          '$1',
        );
        const number = numberOf(index);
        return number
          ? line.replace(
              '<span class="code-line"',
              `<span class="code-line" id="${kind}-line-${number}" data-line-mark="${number}"`,
            )
          : line;
      }).join('');
    })
    .join('<span class="code-gap" aria-hidden="true"></span>');
  const missing = marked.find((index) => !shown.has(index));
  if (missing !== undefined)
    throw new Error(`${sourcePath}:${missing + 1} has a mark but is not in the excerpt`);
  return {
    code,
    count: lines.length,
    marks: marks
      .map((mark) => {
        const index = findLine(lines, mark.line, sourcePath);
        return { ...mark, number: numberOf(index), line: index + 1 };
      })
      .sort((a, b) => a.number - b.number),
  };
};

const renderMarks = (messages, kind, marks) =>
  marks
    .map(
      ({ at: [x, y], line, number, view }) =>
        `<button type="button" class="mark" style="left:${x.toFixed(1)}%;top:${y.toFixed(1)}%" data-mark="${number}"${view ? ` data-view="${view}"${view === 'interior' ? ' hidden' : ''}` : ''} aria-label="${escapeHtml(messages.markLabel.replace('{line}', String(line)))}" aria-describedby="${kind}-line-${number}">${number}</button>`,
    )
    .join('');

const renderWave = (t, peaks) => {
  const bars = peaks
    .map((peak, index) => {
      const height = Math.max(2, Math.round(peak * 100));
      return `<rect x="${index * 4}" y="${(100 - height) / 2}" width="3" height="${height}"/>`;
    })
    .join('');
  return `<svg class="stage-wave" viewBox="0 0 ${peaks.length * 4 - 1} 100" preserveAspectRatio="none" role="img" aria-label="${t('stageWaveAlt')}">${bars}</svg><span class="stage-playhead" data-playhead hidden></span>`;
};

/** The result of one kind: a still picture with its marks, and the controls that bring it to life. */
const renderResult = ({ t, locale, assets, messages }, item, entry, marks) => {
  const name = escapeHtml(localized(entry.name, locale));
  const spots = renderMarks(messages, item.kind, marks);
  if (item.kind === 'sound') {
    return {
      view: `<div class="stage-sound">${renderWave(t, entry.peaks)}${spots}</div>`,
      controls: `<div class="stage-control"><button type="button" class="button button-ghost" data-stage-audio="${escapeHtml(entry.outputHref)}" data-play-label="${t('playSound')}" data-pause-label="${t('pauseSound')}" aria-pressed="false">${t('playSound')}</button></div>`,
    };
  }
  if (item.kind === 'sprite') {
    return {
      view: `<div class="stage-sprite"><img src="${escapeHtml(entry.outputHref)}" alt="${name}" width="${entry.meta.width}" height="${entry.meta.height}" loading="lazy" decoding="async">${spots}</div>`,
      controls: '',
    };
  }
  const exterior = previewHref(entry, 'poster');
  const host =
    item.kind === 'world'
      ? stageHostAttrs(assets.worldWindows?.[entry.id] ?? '', 'world', entry, previewPose(entry))
      : stageHostAttrs(entry.outputHref, item.kind, item);
  const views = item.interior
    ? `<div class="segmented-strip" role="group" aria-label="${t('stageView')}"><button type="button" aria-pressed="true" data-stage-section="exterior" data-still="${exterior}">${t('stageExterior')}</button><button type="button" aria-pressed="false" data-stage-section="interior" data-still="${still(item.interior).src}">${t('stageInterior')}</button></div>`
    : '';
  const playback = item.clip
    ? `<button type="button" class="button button-ghost" data-stage-play data-play-label="${t('motionPlay')}" data-pause-label="${t('motionPause')}" hidden>${t('motionPause')}</button>`
    : '';
  return {
    view: `<div ${host}><img src="${exterior}" ${sizeAttrs(PREVIEW_SIZES.poster)} alt="${name}" loading="lazy" decoding="async"></div>${spots}`,
    controls: `${renderStageControl(t)}${playback}${views}`,
    live: true,
  };
};

const renderScene = (ctx, item, entry, selected) => {
  const { t, locale, messages } = ctx;
  const { code, count, marks } = readExcerpt(item, entry.sourcePath);
  const { view, controls, live } = renderResult(ctx, item, entry, marks);
  const file = escapeHtml(entry.sourcePath.split('/').pop());
  const id = `scene-${item.kind}`;
  return `
    <article class="scene" id="${id}" role="tabpanel" aria-labelledby="tab-${item.kind}" data-scene="${item.kind}"${live ? ' data-stage data-phase="idle"' : ''}${selected ? '' : ' hidden'}>
      <div class="scene-brief">
        <p class="scene-request">${t(item.request)}</p>
        <div class="scene-source">
          <p class="scene-file"><span>${file}</span><a href="${githubUrl}/blob/main/${escapeHtml(entry.sourcePath)}">${escapeHtml(messages.fullSourceLines.replace('{count}', String(count)))}</a></p>
          <pre class="scene-code"><code>${code}</code></pre>
        </div>
      </div>
      <figure class="scene-output">
        <div class="scene-view">${view}</div>
        ${controls ? `<div class="scene-controls">${controls}</div>` : ''}
        <figcaption class="scene-caption"><strong>${escapeHtml(localized(entry.name, locale))}</strong><span>${escapeHtml(localized(entry.specs, locale))}</span><a href="${assetHref(locale, entry)}">${t('stageOpen')}</a></figcaption>
      </figure>
    </article>`;
};

const renderWorkbench = (ctx, byId) => {
  const { t } = ctx;
  const items = WORKBENCH.map((item) => ({
    item,
    entry: byId.get(item.id),
  })).filter(({ entry }) => entry?.outputHref && entry.sourcePath);
  return `
  <section class="section" id="stage" aria-labelledby="stage-title">
    <header class="section-head"><h2 id="stage-title">${t('stageTitle')}</h2><p>${t('stageSubtitle')}</p></header>
    <div class="workbench" data-workbench>
      <div class="scene-tabs" role="tablist" aria-label="${t('stageKinds')}">${items
        .map(
          ({ item }, index) =>
            `<a role="tab" id="tab-${item.kind}" href="#scene-${item.kind}" aria-controls="scene-${item.kind}" aria-selected="${index === 0}"${index === 0 ? '' : ' tabindex="-1"'}>${t(item.label)}</a>`,
        )
        .join(
          '',
        )}</div>${items.map(({ item, entry }, index) => renderScene(ctx, item, entry, index === 0)).join('')}
    </div>
  </section>`;
};

export const renderLandingPage = ({ assets, catalog = [], config, locale = defaultLocale }) => {
  const messages = siteMessages(locale);
  const instruction = messages.instruction.replace('{agentGuideUrl}', agentGuideUrl(config));
  const t = (key) => escapeHtml(key === 'instruction' ? instruction : messages[key]);
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const alternatives = localeRegistry.locales.map((option) => ({
    ...option,
    route: `${option.prefix}/`,
  }));
  const body = `
  <main id="main" class="landing" data-viewer-src="${escapeHtml(assets.viewerJs ?? '')}">
    ${renderHero(t, assets, byId.get(HERO_WORLD.id))}
    ${renderWorkbench({ t, locale, assets, messages }, byId)}
    <section class="section engines" id="engines" aria-labelledby="engines-title">
      <h2 id="engines-title">${t('enginesTitle')}</h2>
      <ul>${ENGINE_TARGETS.map((e) => `<li><a href="${locale.prefix}${e.docPath}"><strong>${escapeHtml(e.label)}</strong><span>${t(e.body)}</span><code>${escapeHtml(e.flag)}</code></a></li>`).join('')}</ul>
    </section>
    <section class="finale" aria-labelledby="finale-title">
      <div class="finale-copy">
        <h2 id="finale-title">${t('finaleTitle')}</h2>
        ${renderPrompt(t, `<a class="prompt-docs" href="${locale.prefix}/docs/">${t('finaleDocs')}</a>`)}
      </div>
      ${renderHarbor(t, 'dusk', ' loading="lazy"')}
    </section>
  </main>`;
  return pageShell({
    active: 'product',
    assets,
    body,
    config,
    description: messages.summary,
    path: `${locale.prefix}/`,
    title: messages.pageTitle,
    locale,
    alternatives,
    structuredData: {
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      name: 'Ashfox',
      url: absoluteUrl(config.siteOrigin, `${locale.prefix}/`),
      inLanguage: locale.code,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Windows, macOS, Linux',
      description: messages.summary,
      license: `${githubUrl}/blob/main/LICENSE`,
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      featureList: [messages.heroSubtitle, messages.stageTitle, messages.enginesTitle],
    },
  });
};
