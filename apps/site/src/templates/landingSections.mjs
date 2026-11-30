import { escapeHtml } from './shell.mjs';
import { AUDIT_PROOF_POINTS, AUDIT_TERMINAL_LINES, ENGINE_TARGETS } from './landingData.mjs';

const formatCount = (template, count, stdCount = 193) =>
  escapeHtml(
    String(template || '')
      .replaceAll('{count}', String(count))
      .replaceAll('{stdCount}', String(stdCount)),
  );

const renderDiffEditor = (t) => `        <div class="diff-editor source-window" id="source">
          <div class="diff-token-bar">
            <span class="diff-token-label">${t('diffClickHint')}</span>
            <div class="diff-tokens" data-diff-tokens></div>
          </div>
          <div class="diff-patch" aria-label="Source diff">
            <pre><code data-diff-patch><span class="diff-ctx">  1  ashfox 1</span>
<span class="diff-del">-    model scifi_drone { import "std/model/rig/drone" as drone_rig; }</span>
<span class="diff-add">+    model griffin_boss { import "std/model/rig/winged_quadruped" as wq; }</span></code></pre>
          </div>
          <div class="source-code">
            <pre tabindex="0" aria-label="${t('sourceExcerpt')}"><code data-source-code>${t('loadingSource')}</code></pre>
          </div>
        </div>`;

const renderDiffOutput = (t, assets, griffin, catalogHref) => `        <div class="diff-output">
          <div class="diff-stage-3d" data-diff-pane="3d">
            <div class="world-stage-wrap">
              <div class="world-stage" data-live-model data-model-src="${assets.heroModel}"><img src="${griffin.posterSrc}" width="640" height="360" fetchpriority="high" alt="${t('heroAlt')}"></div>
            </div>
            <div class="diff-stage-controls" data-diff-3d-controls>
              <div class="segmented-strip" role="group" aria-label="${t('modelControls')}">${[
                ['idle', t('lookAround')],
                ['wing_display', t('spreadWings')],
                ['wing_flap', t('greet')],
              ]
                .map(
                  ([id, label]) =>
                    `<button data-model-motion="${id}" aria-pressed="false" disabled>${label}</button>`,
                )
                .join('')}</div>
              <details class="view-options"><summary>${t('cameraViews')}</summary><div class="view-controls"><button data-model-view="3.14159" disabled>${t('front')}</button><button data-model-view="4.71239" disabled>${t('side')}</button><button data-model-view="3.79159" disabled>${t('reset')}</button></div></details>
            </div>
          </div>
          <div class="diff-stage-2d" data-diff-pane="2d" hidden>
            <div class="diff-2d-canvas">
              <img class="diff-2d-sprite" data-diff-image src="${escapeHtml(catalogHref('/media/catalog/iron-sword.png'))}" width="256" height="256" alt="${t('swordAlt')}">
              <div class="diff-2d-tile" data-diff-tile hidden></div>
            </div>
            <div class="diff-2d-meta">
              <img class="diff-2d-native" data-diff-native src="${escapeHtml(catalogHref('/media/catalog/iron-sword.png'))}" width="32" height="32" alt="">
              <span data-diff-2d-label>32x32 PNG, material = weapon.steel</span>
            </div>
          </div>
          <div class="diff-stage-sfx" data-diff-pane="sfx" hidden>
            <img class="diff-sfx-wave" data-diff-wave src="${escapeHtml(catalogHref('/media/catalog/claw-hit.svg'))}" width="480" height="160" alt="${t('waveAlt')}">
            <div class="diff-sfx-controls">
              <button type="button" class="button button-primary" data-diff-play>${t('playSound')}</button>
              <span class="workbench-path" data-diff-sfx-label>claw_hit, seed = 42</span>
            </div>
            <audio data-diff-audio preload="none" src="${escapeHtml(catalogHref('/media/catalog/claw-hit.wav'))}" hidden></audio>
          </div>
        </div>`;

export const renderLiveDiffStage = (t, locale, assets, griffin, catalogVersionMap, catalogHref) => `
    <div class="diff-workbench" id="stage" data-live-diff data-locale="${locale.code}" data-catalog-versions="${escapeHtml(JSON.stringify(catalogVersionMap))}">
      <div class="diff-topbar">
        <div class="segmented-strip" role="tablist" aria-label="${t('diffStageTitle')}">
          <button type="button" data-diff-domain="model" aria-pressed="true">${t('diffTabModel')}</button>
          <button type="button" data-diff-domain="structure" aria-pressed="false">${t('diffTabStructure')}</button>
          <button type="button" data-diff-domain="vfx" aria-pressed="false">${t('diffTabVfx')}</button>
          <button type="button" data-diff-domain="2d" aria-pressed="false">${t('diffTab2d')}</button>
          <button type="button" data-diff-domain="sfx" aria-pressed="false">${t('diffTabSfx')}</button>
        </div>
        <span class="workbench-path" data-diff-filepath>showcase/assets/models/griffin_boss.ashfox</span>
      </div>
      <div class="diff-split">
${renderDiffEditor(t)}
${renderDiffOutput(t, assets, griffin, catalogHref)}
      </div>
      <div class="workbench-statusbar">
        <span data-model-status role="status">${t('modelStatus')}</span>
        <div class="world-index">
          <a data-diff-studio-link href="${locale.prefix}/assets/?asset=griffin">${t('openInStudio')} →</a>
          <a data-diff-source-link href="/showcase/assets/models/griffin_boss.ashfox">${t('exploreSource')}</a>
          <a data-diff-download-link href="${escapeHtml(catalogHref('/media/catalog/griffin.glb'))}" download>${t('downloadModel')}</a>
        </div>
      </div>
    </div>`;

export const renderDomainsSection = (t, messages, counts, locale, showcase, catalogHref) => {
  const griffin =
    showcase.entries.find((entry) => entry.entryName === 'griffin_boss') || showcase.entries[0];
  const domainItems = [
    {
      id: 'model',
      span: 'showcase-item-lead',
      query: '?domain=model',
      title: t('domainModelTitle'),
      count: counts.model,
      specs: t('domainModelSpecs'),
      visual: `<img class="specimen-poster" src="${griffin.posterSrc}" alt="${t('heroAlt')}" width="640" height="360">`,
      extraAction: `<a class="section-link" href="${griffin.replayVideoSrc}" data-replay data-replay-name="${t('griffin')}" data-replay-poster="${griffin.posterSrc}" aria-haspopup="dialog">${t('watchReplay')}</a>`,
    },
    {
      id: 'structure',
      span: 'showcase-item-feature',
      query: '?domain=structure',
      title: t('domainStructureTitle'),
      count: counts.structure,
      specs: t('domainStructureSpecs'),
      visual: `<img class="specimen-poster" src="${escapeHtml(catalogHref('/media/catalog/thumbs/tavern.png'))}" alt="${t('structureAlt')}" width="640" height="480">`,
      extraAction: '',
    },
    {
      id: 'vfx',
      span: 'showcase-item-third',
      query: '?domain=vfx',
      title: t('domainVfxTitle'),
      count: counts.vfx,
      specs: t('domainVfxSpecs'),
      visual: `<img class="specimen-poster" src="${escapeHtml(catalogHref('/media/catalog/thumbs/flame-cleave.png'))}" alt="${t('vfxAlt')}" width="640" height="480">`,
      extraAction: '',
    },
    {
      id: 'sprite',
      span: 'showcase-item-third',
      query: '?domain=sprite',
      title: t('domainSpriteTitle'),
      count: counts.twod,
      specs: t('domainSpriteSpecs'),
      visual: `<div class="domain-pixel-pair"><img class="pixel-art" src="${escapeHtml(catalogHref('/media/catalog/iron-sword.png'))}" alt="${t('swordAlt')}" width="128" height="128"><img class="pixel-art" src="${escapeHtml(catalogHref('/media/catalog/oak-planks.png'))}" alt="${t('tileAlt')}" width="128" height="128"></div>`,
      extraAction: '',
    },
    {
      id: 'sound',
      span: 'showcase-item-third',
      query: '?domain=sound',
      title: t('domainSoundTitle'),
      count: counts.sound,
      specs: t('domainSoundSpecs'),
      visual: `<img class="domain-wave-art" src="${escapeHtml(catalogHref('/media/catalog/claw-hit.svg'))}" alt="${t('waveAlt')}" width="480" height="160">`,
      extraAction: '',
    },
  ];
  const articles = domainItems
    .map(
      (item, index) => `
      <article class="domain-showcase-item ${item.span}" data-domain-card="${item.id}" data-reveal style="--reveal-delay:${index * 55}ms">
        <a class="domain-visual-link" href="${locale.prefix}/assets/${item.query}" aria-label="${item.title}">
          <div class="domain-visual">${item.visual}</div>
        </a>
        <div class="domain-meta">
          <div class="domain-meta-head">
            <h3><a href="${locale.prefix}/assets/${item.query}">${item.title}</a></h3>
            <span class="domain-count-text">${item.count} ${t('domainUnitLabel')}</span>
          </div>
          <p class="domain-spec-line">${item.specs}</p>
          <div class="domain-actions">
            <a class="section-link" href="${locale.prefix}/assets/${item.query}">${t('domainsExploreCta')} →</a>
            ${item.extraAction}
          </div>
        </div>
      </article>`,
    )
    .join('');

  return `
  <section class="landing-section domains-section" id="domains" aria-labelledby="domains-title">
    <div class="section-head section-head-stack" data-reveal>
      <h2 id="domains-title">${t('domainsTitle')}</h2>
      <p class="section-subtitle">${t('domainsSubtitle')}</p>
    </div>
    <div class="domain-showcase-grid">${articles}</div>
    <div class="studio-editorial-bar" data-reveal>
      <p>${formatCount(messages.studioBannerText, counts.all, 193)}</p>
      <a class="section-link" href="${locale.prefix}/assets/">${formatCount(messages.studioBannerCta, counts.all)} →</a>
    </div>
  </section>
  <dialog class="replay-dialog" data-replay-dialog aria-labelledby="replay-title" aria-describedby="replay-description">
    <div class="replay-header"><div><p>${t('watchReplay')}</p><h2 id="replay-title" data-replay-title></h2></div><button type="button" class="replay-close" data-replay-close aria-label="${t('closeReplay')}" autofocus>×</button></div>
    <video data-replay-video controls playsinline preload="none" width="960" height="540" aria-labelledby="replay-title"></video>
    <p class="replay-error" data-replay-error role="status" hidden>${t('replayFailed')}</p>
    <div class="replay-footer"><p id="replay-description">${t('provenance')}</p><a data-replay-file>${t('openReplayFile')}</a></div>
  </dialog>`;
};

const renderEnginePanel = (engine, index, t, locale) => {
  const artifacts = engine.artifacts
    .map((item) => `<li><code>${escapeHtml(item)}</code></li>`)
    .join('');
  return `
    <div class="engine-panel" id="engine-panel-${engine.id}" role="tabpanel" data-engine-panel="${engine.id}"${index === 0 ? '' : ' hidden'}>
      <div class="engine-spec-col">
        <div class="engine-meta-head">
          <code class="engine-flag-text">${escapeHtml(engine.flag)}</code>
          <a class="section-link" href="${locale.prefix}${engine.docPath}">${t(engine.docKey)} →</a>
        </div>
        <p class="engine-desc">${t(engine.descKey)}</p>
        <div class="engine-artifacts">
          <p class="engine-sub-label">${t('enginesArtifactsLabel')}</p>
          <ul>${artifacts}</ul>
        </div>
      </div>
      <div class="engine-code-col">
        <div class="engine-code-head">
          <span>${t('enginesSnippetLabel')}: ${escapeHtml(engine.fileLabel)}</span>
          <button type="button" class="button button-ghost engine-copy-btn" data-copy-engine-code data-default-label="${t('copy')}" data-copied-label="${t('copied')}">${t('copy')}</button>
        </div>
        <pre tabindex="0"><code data-engine-code>${escapeHtml(engine.code)}</code></pre>
      </div>
    </div>`;
};

export const renderEnginesSection = (t, locale) => {
  const tabs = ENGINE_TARGETS.map(
    (engine, index) =>
      `<button type="button" role="tab" data-engine-tab="${engine.id}" aria-controls="engine-panel-${engine.id}" aria-selected="${String(index === 0)}" aria-pressed="${String(index === 0)}">${escapeHtml(engine.label)}</button>`,
  ).join('');
  const panels = ENGINE_TARGETS.map((engine, index) =>
    renderEnginePanel(engine, index, t, locale),
  ).join('');
  return `
  <section class="landing-section engines-section" id="engines" aria-labelledby="engines-title">
    <div class="section-head section-head-stack" data-reveal>
      <h2 id="engines-title">${t('enginesTitle')}</h2>
      <p class="section-subtitle">${t('enginesSubtitle')}</p>
    </div>
    <div class="engine-workbench" data-engine-showcase data-reveal>
      <div class="engine-topbar">
        <div class="segmented-strip" role="tablist" aria-label="${t('enginesTitle')}">${tabs}</div>
      </div>
      <div class="engine-panels">${panels}</div>
    </div>
  </section>`;
};

export const renderAuditProofSection = (t, locale) => {
  const terminalLines = AUDIT_TERMINAL_LINES.map((line, index) => {
    if (index === 0) {
      return `<span class="audit-cmd">${escapeHtml(line)}</span>`;
    }
    const splitAt = line.indexOf('  ');
    if (splitAt === -1) return `<span>${escapeHtml(line)}</span>`;
    const key = line.slice(0, splitAt);
    const val = line.slice(splitAt);
    return `<span><span class="audit-key">${escapeHtml(key)}</span>${escapeHtml(val)}</span>`;
  }).join('\n');

  const proofPoints = AUDIT_PROOF_POINTS.map(
    (point) => `
      <div class="audit-proof-point">
        <h3>${t(point.titleKey)}</h3>
        <p>${t(point.descKey)}</p>
        <a class="section-link" href="${locale.prefix}${point.href}">${t(point.linkKey)} →</a>
      </div>`,
  ).join('');

  return `
  <section class="landing-section audit-section" id="workflow" aria-labelledby="workflow-title">
    <div class="section-head section-head-stack" data-reveal>
      <h2 id="workflow-title">${t('workflowShortTitle')}</h2>
      <p class="section-subtitle">${t('workflowSubtitle')}</p>
    </div>
    <div class="audit-terminal" data-reveal>
      <pre tabindex="0"><code>${terminalLines}</code></pre>
    </div>
    <div class="audit-proof-grid" data-reveal>${proofPoints}</div>
  </section>`;
};
