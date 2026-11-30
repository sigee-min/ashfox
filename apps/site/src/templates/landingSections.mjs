import { escapeHtml, githubUrl } from './shell.mjs';
import {
  AUDIT_GATES,
  COMPARISON_ROWS,
  DOMAIN_MATRIX,
  ENGINE_TARGETS,
  HANDOFF_MOSAIC,
} from './landingData.mjs';

const formatCount = (template, count) =>
  escapeHtml(String(template || '').replace('{count}', String(count)));

const renderEnginePanel = (engine, index, t, locale) => {
  const artifacts = engine.artifacts
    .map((item) => `<li><code>${escapeHtml(item)}</code></li>`)
    .join('');
  return `
    <div class="engine-panel" id="engine-panel-${engine.id}" role="tabpanel" data-engine-panel="${engine.id}"${index === 0 ? '' : ' hidden'}>
      <div class="engine-spec-col">
        <div class="engine-meta-head">
          <span class="engine-flag-pill">${escapeHtml(engine.flag)}</span>
          <a class="section-link" href="${locale.prefix}${engine.docPath}">${t(engine.docKey)} →</a>
        </div>
        <p class="engine-desc">${t(engine.descKey)}</p>
        <div class="engine-artifacts">
          <span class="engine-sub-label">${t('enginesArtifactsLabel')}</span>
          <ul>${artifacts}</ul>
        </div>
      </div>
      <div class="engine-code-col">
        <div class="engine-code-head">
          <span>${t('enginesSnippetLabel')} · ${escapeHtml(engine.fileLabel)}</span>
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
      <span class="section-eyebrow">${t('enginesEyebrow')}</span>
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

export const renderDomainsSection = (t, counts, locale) => {
  const domainCountMap = {
    model: counts.model,
    structure: counts.structure,
    sprite: counts.twod,
    vfx: counts.vfx,
    sound: counts.sound,
  };
  const cards = DOMAIN_MATRIX.map(
    (domain, index) => `
      <a class="domain-card" href="${locale.prefix}/assets/${domain.query}" data-domain-card="${domain.id}" data-reveal style="--reveal-delay:${index * 55}ms">
        <div class="domain-card-head">
          <span class="domain-tag">${escapeHtml(domain.tag)}</span>
          <span class="domain-count">${domainCountMap[domain.id] || 0}</span>
        </div>
        <h3>${t(domain.titleKey)}</h3>
        <p class="domain-summary">${t(domain.summaryKey)}</p>
        <p class="domain-specs">${t(domain.specsKey)}</p>
        <span class="domain-cta">${t('domainsExploreCta')} →</span>
      </a>`,
  ).join('');
  return `
  <section class="landing-section domains-section" id="domains" aria-labelledby="domains-title">
    <div class="section-head section-head-stack" data-reveal>
      <span class="section-eyebrow">${t('domainsEyebrow')}</span>
      <h2 id="domains-title">${t('domainsTitle')}</h2>
      <p class="section-subtitle">${t('domainsSubtitle')}</p>
    </div>
    <div class="domains-grid">${cards}</div>
  </section>`;
};

export const renderComparisonSection = (t) => {
  const rows = COMPARISON_ROWS.map(
    (row) => `
        <tr>
          <th scope="row">${t(row.capKey)}</th>
          <td class="comp-ashfox" data-col-label="${t('compColAshfox')}">${t(row.ashfoxKey)}</td>
          <td data-col-label="${t('compColDiffusion')}">${t(row.diffKey)}</td>
          <td data-col-label="${t('compColManual')}">${t(row.manualKey)}</td>
        </tr>`,
  ).join('');
  return `
  <section class="landing-section comparison-section" id="comparison" aria-labelledby="comparison-title">
    <div class="section-head section-head-stack" data-reveal>
      <span class="section-eyebrow">${t('comparisonEyebrow')}</span>
      <h2 id="comparison-title">${t('comparisonTitle')}</h2>
      <p class="section-subtitle">${t('comparisonSubtitle')}</p>
    </div>
    <div class="comparison-table-wrap" data-reveal>
      <table class="comparison-table">
        <thead>
          <tr>
            <th scope="col">${t('compColCapability')}</th>
            <th scope="col" class="comp-ashfox">${t('compColAshfox')}</th>
            <th scope="col">${t('compColDiffusion')}</th>
            <th scope="col">${t('compColManual')}</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </section>`;
};

export const renderAuditPipelineSection = (t, locale) => {
  const gates = AUDIT_GATES.map(
    (gate) => `
        <article class="gate-card">
          <div class="gate-card-head">
            <h3>${t(gate.titleKey)}</h3>
            <span class="pillar-badge pillar-badge-pass">PASS</span>
          </div>
          <code class="gate-spec-code">${t(gate.specKey)}</code>
          <p>${t(gate.descKey)}</p>
        </article>`,
  ).join('');
  return `
  <section class="landing-section" id="workflow" aria-labelledby="workflow-title">
    <div class="section-head section-head-stack" data-reveal>
      <span class="section-eyebrow">${t('workflowEyebrow')}</span>
      <h2 id="workflow-title">${t('workflowShortTitle')}</h2>
      <p class="section-subtitle">${t('workflowSubtitle')}</p>
    </div>
    <div class="audit-pipeline" data-reveal>
      <div class="audit-pipeline-bar">
        <code>${t('workflowCliBadge')}</code>
        <span class="pillar-badge pillar-badge-pass">${t('workflowStatusPass')}</span>
      </div>
      <div class="audit-gates-grid">${gates}</div>
      <div class="audit-pipeline-foot">
        <a class="section-link" href="${locale.prefix}/docs/language/reference/">${t('workflowLinkRef')} →</a>
        <a class="section-link" href="${locale.prefix}/docs/guides/observe/">${t('workflowLinkObserve')} →</a>
        <a class="section-link" href="${locale.prefix}/docs/guides/sdk/">${t('workflowLinkSdk')} →</a>
      </div>
    </div>
  </section>`;
};

const renderDiffEditor = (t) => `        <div class="diff-editor source-window" id="source">
          <div class="diff-token-bar">
            <span class="diff-token-label">${t('diffClickHint')}</span>
            <div class="diff-tokens" data-diff-tokens></div>
          </div>
          <div class="diff-patch" aria-label="git diff">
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
              <div class="drag-cue" data-drag-cue aria-hidden="true">↔ ${t('dragCue')}</div>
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
              <span data-diff-2d-label>32×32 PNG · material = weapon.steel</span>
            </div>
          </div>
          <div class="diff-stage-sfx" data-diff-pane="sfx" hidden>
            <img class="diff-sfx-wave" data-diff-wave src="${escapeHtml(catalogHref('/media/catalog/claw-hit.svg'))}" width="480" height="160" alt="${t('waveAlt')}">
            <div class="diff-sfx-controls">
              <button type="button" class="button button-primary" data-diff-play>▶ ${t('playSound')}</button>
              <span class="workbench-path" data-diff-sfx-label>claw_hit · seed = 42</span>
            </div>
            <audio data-diff-audio preload="none" src="${escapeHtml(catalogHref('/media/catalog/claw-hit.wav'))}" hidden></audio>
          </div>
        </div>`;

export const renderLiveDiffStage = (t, locale, assets, griffin, catalogVersionMap, catalogHref) => `
  <section class="landing-section stage-section" id="stage" aria-labelledby="diff-stage-title">
    <div class="section-head section-head-compact" data-reveal>
      <h2 id="diff-stage-title">${t('diffStageTitle')}</h2>
    </div>
    <div class="diff-workbench" data-live-diff data-locale="${locale.code}" data-catalog-versions="${escapeHtml(JSON.stringify(catalogVersionMap))}" data-reveal>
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
    </div>
  </section>`;

export const renderFrontierShowcase = (t, messages, counts, locale, showcase, catalogHref) => {
  const griffin =
    showcase.entries.find((entry) => entry.entryName === 'griffin_boss') || showcase.entries[0];
  const proofCards = [
    `<article class="creature-card" data-reveal style="--reveal-delay:0ms">
        <div class="creature-stage"><img class="specimen-poster" src="${griffin.posterSrc}" alt="${t('griffin')}" width="640" height="360" loading="lazy"></div>
        <div class="creature-foot">
          <div class="creature-title-row"><h3>${t('griffin')}</h3><span class="proof-spec-badge">${t('proofSpecGriffin')}</span></div>
          <div class="col-footer">
            <a href="${githubUrl}/blob/main/showcase/assets/models/griffin_boss.ashfox">${t('exploreSource')}</a>
            <a href="${griffin.glbHref}" download>${t('downloadGlb')}</a>
            <a href="${griffin.replayVideoSrc}" data-replay data-replay-name="${t('griffin')}" data-replay-poster="${griffin.posterSrc}" aria-haspopup="dialog">▶ ${t('watchReplay')}</a>
          </div>
        </div>
      </article>`,
    `<article class="creature-card" data-reveal style="--reveal-delay:70ms">
        <div class="creature-stage"><img src="${escapeHtml(catalogHref('/media/catalog/thumbs/scifi-airlock.png'))}" alt="${t('scifiAirlock')}" width="640" height="480" loading="lazy"></div>
        <div class="creature-foot">
          <div class="creature-title-row"><h3>${t('scifiAirlock')}</h3><span class="proof-spec-badge">${t('proofSpecAirlock')}</span></div>
          <div class="col-footer">
            <a href="${githubUrl}/blob/main/showcase/assets/structures/scifi_airlock.ashfox">${t('exploreSource')}</a>
            <a href="${escapeHtml(catalogHref('/media/catalog/scifi-airlock.glb'))}" download>${t('downloadGlb')}</a>
            <a href="${locale.prefix}/assets/?asset=scifi_airlock">${t('openInStudio')} →</a>
          </div>
        </div>
      </article>`,
    `<article class="creature-card" data-reveal style="--reveal-delay:140ms">
        <div class="creature-stage"><img src="${escapeHtml(catalogHref('/media/catalog/thumbs/flame-cleave.png'))}" alt="${t('flameCleave')}" width="640" height="480" loading="lazy"></div>
        <div class="creature-foot">
          <div class="creature-title-row"><h3>${t('flameCleave')}</h3><span class="proof-spec-badge">${t('proofSpecFlame')}</span></div>
          <div class="col-footer">
            <a href="${githubUrl}/blob/main/showcase/assets/vfx/flame_cleave.ashfox">${t('exploreSource')}</a>
            <a href="${escapeHtml(catalogHref('/media/catalog/flame-cleave.glb'))}" download>${t('downloadGlb')}</a>
            <a href="${locale.prefix}/assets/?asset=flame_cleave">${t('openInStudio')} →</a>
          </div>
        </div>
      </article>`,
  ].join('');
  const mosaicCells = HANDOFF_MOSAIC.map(
    ({ src, kind }) =>
      `<span class="mosaic-cell mosaic-cell-${kind}"><img src="${escapeHtml(catalogHref(src))}" width="${kind === 'pixel' ? 32 : 256}" height="${kind === 'pixel' ? 32 : 256}" loading="lazy" alt=""></span>`,
  ).join('');
  return `
  <section class="landing-section" id="frontier" aria-labelledby="frontier-title">
    <div class="section-head section-head-compact" data-reveal><h2 id="frontier-title">${t('builtShowcaseTitle')}</h2></div>
    <div class="frontier-grid">
      ${proofCards}
      <a class="studio-handoff-card" href="${locale.prefix}/assets/" data-reveal style="--reveal-delay:210ms">
        <div class="handoff-mosaic" aria-hidden="true"><div class="mosaic-grid">${mosaicCells}</div><img class="mosaic-wave" src="${escapeHtml(catalogHref('/media/catalog/claw-hit.svg'))}" width="480" height="160" loading="lazy" alt=""></div>
        <div class="handoff-body">
          <div>
            <h3>${t('studioHandoffTitle')}</h3>
            <div class="handoff-pills">
              <span>${formatCount(messages.studioHandoffModels, counts.model)}</span>
              <span>${formatCount(messages.studioHandoffStructures, counts.structure)}</span>
              <span>${formatCount(messages.studioHandoffVfx, counts.vfx)}</span>
              <span>${formatCount(messages.studioHandoffSprites, counts.twod)}</span>
              <span>${formatCount(messages.studioHandoffSounds, counts.sound)}</span>
            </div>
          </div>
          <span class="button button-primary">${formatCount(messages.studioHandoffCta, counts.all)} →</span>
        </div>
      </a>
    </div>
    <p class="evidence-note">${t('provenance')}</p>
  </section>
  <dialog class="replay-dialog" data-replay-dialog aria-labelledby="replay-title" aria-describedby="replay-description">
    <div class="replay-header"><div><p>${t('watchReplay')}</p><h2 id="replay-title" data-replay-title></h2></div><button type="button" class="replay-close" data-replay-close aria-label="${t('closeReplay')}" autofocus>×</button></div>
    <video data-replay-video controls playsinline preload="none" width="960" height="540" aria-labelledby="replay-title"></video>
    <p class="replay-error" data-replay-error role="status" hidden>${t('replayFailed')}</p>
    <div class="replay-footer"><p id="replay-description">${t('provenance')}</p><a data-replay-file>${t('openReplayFile')}</a></div>
  </dialog>`;
};
