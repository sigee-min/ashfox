import { escapeHtml } from '@ashfox/internal-contracts';
import { defaultLocale, localeRegistry } from '../locales.mjs';
import { siteMessages } from '../messages.mjs';
import { entryFacts, entryName } from '../studio/facts.js';
import { PAGE_SIZE } from '../studio/pagination.js';
import { previewHref, PREVIEW_SIZES } from '../studio/previews.js';
import { NINE_SLICE_PREVIEW_BOUNDS, ZOOM_STEPS } from '../studio/spriteLayout.js';
import { pageShell } from './shell.mjs';
import { galleryDomain } from '../../../../scripts/landing/domains.js';
import { DOMAINS } from '../studio/state.js';

const WAVE_SIZE = [480, 160];

/** Every list picture is a file that already exists: a still, the sprite itself, or the waveform. */
const listPicture = (entry) => {
  const { preview } = galleryDomain(entry.domain);
  if (preview === '3d')
    return {
      preview,
      src: previewHref(entry, 'thumb'),
      size: PREVIEW_SIZES.thumb,
    };
  if (preview === 'wave') return { preview, src: entry.thumbHref, size: WAVE_SIZE };
  return {
    preview,
    src: entry.outputHref,
    size: [entry.meta.width, entry.meta.height],
  };
};

const renderCard = (entry, index, messages, locale) => {
  const { preview, src, size } = listPicture(entry);
  const hidden = index >= PAGE_SIZE ? ' hidden' : '';
  return `<li${hidden}><a class="asset-row" data-gallery-card="${escapeHtml(entry.id)}" href="${locale.prefix}/assets/?asset=${encodeURIComponent(entry.id)}"${hidden}>
          <span class="asset-row-picture" data-preview="${preview}"><img src="${escapeHtml(src)}" width="${size[0]}" height="${size[1]}" alt="" loading="lazy" decoding="async"></span>
          <span class="asset-row-text"><strong>${escapeHtml(entryName(entry, locale.code))}</strong><span>${escapeHtml(entryFacts(entry, messages)[0])}</span></span>
        </a></li>`;
};

const renderKinds = (catalog, t) =>
  DOMAINS.map((id, index) => {
    const count = id === 'all' ? catalog.length : catalog.filter((e) => e.domain === id).length;
    const label = t(id === 'all' ? 'studioAll' : galleryDomain(id).label);
    return `<button type="button" class="kind" data-domain-tab="${id}" aria-pressed="${String(index === 0)}">${label} <span>${count}</span></button>`;
  }).join('');

const renderLibrary = (t, messages, catalog, locale) => `
      <section class="library" data-studio-gallery aria-labelledby="studio-title">
        <div class="library-head">
          <h1 class="studio-title" id="studio-title">${t('studioTitle')} <span class="studio-count" role="status" data-catalog-count>${catalog.length} ${t('studioCountLabel')}</span></h1>
          <label class="studio-search">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2 2h9v9H2zM11 11l3 3" fill="none" stroke="currentColor" stroke-width="2"/></svg>
            <input type="search" data-studio-search placeholder="${t('studioSearchPlaceholder')}" aria-label="${t('studioSearchPlaceholder')}"><kbd aria-hidden="true">/</kbd>
          </label>
          <div class="kinds" role="group" aria-label="${t('studioFilterLabel')}">${renderKinds(catalog, t)}</div>
          <label class="field" data-genre-wrap hidden>${t('studioGenreLabel')}<select data-genre-select></select></label>
        </div>
        <ul class="asset-list" data-studio-gallery-grid>${catalog.map((entry, index) => renderCard(entry, index, messages, locale)).join('')}</ul>
        <div class="studio-empty" data-gallery-empty hidden>
          <h2>${t('studioEmptyTitle')}</h2><p>${t('studioEmptyBody')}</p>
          <button type="button" class="button button-ghost" data-gallery-reset>${t('studioResetFilters')}</button>
        </div>
        <nav class="studio-pager" data-gallery-pager aria-label="${t('studioPagerLabel')}"></nav>
      </section>`;

const field = (label, attr, options) =>
  `<label class="field">${label}<select ${attr}>${options.map(([value, text]) => `<option value="${value}">${text}</option>`).join('')}</select></label>`;

const toggle = (label, attrs) =>
  `<button type="button" class="tool" ${attrs} aria-pressed="false">${label}</button>`;

const renderStageViews = (t) => {
  const keys = [
    ['W A S D', t('flyMove')],
    ['Space / Shift', t('flyUpDown')],
    [t('flyWheel'), t('flySpeed')],
    ['R', t('flyReset')],
    ['Esc', t('flyRelease')],
  ];
  return `
          <div class="studio-3d" data-stage-3d hidden>
            <img class="stage-poster" data-stage-poster width="${PREVIEW_SIZES.poster[0]}" height="${PREVIEW_SIZES.poster[1]}" alt="">
            <div class="studio-3d-host" data-inspector-3d role="group" aria-labelledby="inspector-title"></div>
            <div class="fly-hint" data-spectator-hud hidden>
              <strong>${t('flyTitle')}</strong>
              <dl>${keys.map(([key, text]) => `<div><dt><kbd>${key}</kbd></dt><dd>${text}</dd></div>`).join('')}</dl>
            </div>
            <span class="stage-caption" data-hud-tris hidden></span>
            <div class="studio-loading" data-stage-loading role="progressbar" aria-label="${t('stageLoading')}" hidden>
              <span>${t('stageLoading')}</span>
              <div class="studio-loading-track"><div class="studio-loading-fill" data-stage-progress></div></div>
            </div>
            <p class="stage-error" role="status" data-stage-error hidden>${t('viewerUnavailable')}</p>
            <button type="button" class="button button-ghost stage-retry" data-stage-retry hidden>${t('retry')}</button>
          </div>
          <div class="studio-2d" data-stage-2d data-backdrop="checker" hidden>
            <div class="studio-2d-canvas" data-2d-canvas-wrap>
              <img class="inspector-sprite-preview" data-inspector-sprite hidden alt="">
              <div class="inspector-tile-grid" data-inspector-tile role="img" aria-labelledby="inspector-title" hidden></div>
            </div>
            <div class="nineslice-box" data-nineslice-stage data-nineslice-box hidden>
              <button type="button" class="nineslice-handle" data-nineslice-handle aria-label="${t('nineSliceLabel')}"></button>
            </div>
          </div>
          <div class="studio-audio" data-stage-audio hidden>
            <canvas class="audio-wave-canvas" data-audio-canvas width="720" height="240" role="img" aria-label="${t('waveAlt')}"></canvas>
            <audio data-studio-audio preload="none" hidden></audio>
          </div>
          <button type="button" class="button button-primary stage-open" data-stage-open hidden></button>`;
};

const renderPlayback = (t) => `
            <div class="bar-line" data-motion-bar hidden>
              <button type="button" class="tool tool-play" data-motion-play aria-pressed="false"></button>
              ${field(t('motionClip'), 'data-motion-clip', [])}
              ${field(t('motionSpeed'), 'data-motion-speed', [
                ['0.5', '0.5×'],
                ['1', '1×'],
                ['2', '2×'],
              ])}
              <input type="range" min="0" max="1000" value="0" data-motion-scrub aria-label="${t('motionTimeline')}">
              <span class="bar-time" data-motion-time></span>
            </div>
            <div class="bar-line" data-audio-bar hidden>
              <button type="button" class="tool tool-play" data-audio-play aria-pressed="false"></button>
              ${toggle(t('audioLoop'), 'data-audio-loop')}
              <div class="segmented-strip" role="group" aria-label="${t('audioVariant')}" data-audio-variants hidden>
                <button type="button" data-audio-variant="base" aria-pressed="true">${t('audioBase')}</button>
                <button type="button" data-audio-variant="alternate" aria-pressed="false">${t('audioAlt')}</button>
              </div>
              <input type="range" min="0" max="1000" value="0" data-audio-seek aria-label="${t('motionTimeline')}">
              <span class="bar-time" data-audio-time></span>
            </div>`;

const renderViewControls = (t) => {
  const { width, height } = NINE_SLICE_PREVIEW_BOUNDS;
  const fullscreen = `<button type="button" class="tool tool-end" data-hud-fullscreen title="F">${t('hudFullscreen')}</button>`;
  const slider = (label, axis, { min, max, defaultValue }) =>
    `<label class="field">${label}<input type="range" min="${min}" max="${max}" value="${defaultValue}" data-nineslice-${axis}></label>`;
  return `
            <div class="bar-line" data-hud-3d hidden>
              <label class="field"><select data-hud-cam aria-label="${t('hudView')}">
                <option value="" selected hidden>${t('hudView')}</option>
                ${[
                  ['iso', 'camIso'],
                  ['front', 'camFront'],
                  ['side', 'camSide'],
                  ['top', 'camTop'],
                  ['reset', 'camReset'],
                ]
                  .map(([value, key]) => `<option value="${value}">${t(key)}</option>`)
                  .join('')}
              </select></label>
              ${toggle(t('camModeFly'), 'data-hud-fly')}
              ${toggle(t('hudRotate'), 'data-hud-rotate')}
              ${toggle(t('hudGrid'), 'data-hud-grid title="G"')}
              ${toggle(t('hudWireframe'), 'data-hud-wireframe title="W"')}
              ${field(t('hudBackdrop'), 'data-hud-backdrop', [
                ['obsidian', t('backdropSky')],
                ['slate', t('backdropDark')],
                ['light', t('backdropLight')],
              ])}
              ${field(t('hudLod'), 'data-hud-lod', [
                ['auto', t('lodAuto')],
                ['LOD0', 'LOD 0'],
                ['LOD1', 'LOD 1'],
                ['LOD2', 'LOD 2'],
              ])}
              ${fullscreen}
            </div>
            <div class="bar-line" data-2d-bar hidden>
              <div class="segmented-strip" role="group" aria-label="${t('pixelZoom')}" data-2d-canvas-controls>${ZOOM_STEPS.map((zoom) => `<button type="button" data-2d-zoom="${zoom}" aria-pressed="false">${zoom}×</button>`).join('')}</div>
              <span class="bar-group" data-2d-canvas-controls>${toggle(t('pixelGrid'), 'data-2d-grid')}</span>
              ${toggle(t('studioToggleTile'), 'data-2d-tile-toggle')}
              <span class="bar-group" data-nineslice-controls hidden>
                ${slider(t('nineSliceWidth'), 'width', width)}${slider(t('nineSliceHeight'), 'height', height)}
                <span class="bar-time" data-nineslice-size></span>
              </span>
              ${field(t('hudBackdrop'), 'data-2d-backdrop', [
                ['checker', t('backdropChecker')],
                ['dark', t('backdropDark')],
                ['light', t('backdropLight')],
              ])}
              ${fullscreen}
            </div>`;
};

const renderStage = (t) => `
        <div class="detail-stage" data-detail-stage>
          <nav class="detail-nav" data-detail-nav aria-label="${t('studioStageNav')}">
            <button type="button" class="tool" data-studio-back>← ${t('studioBack')}</button>
            <span class="detail-position" data-studio-position></span>
            <button type="button" class="tool" data-studio-step="-1" aria-label="${t('studioPrev')}">‹</button>
            <button type="button" class="tool" data-studio-step="1" aria-label="${t('studioNext')}">›</button>
          </nav>
          <div class="stage-frame">${renderStageViews(t)}
          </div>
          <div class="stage-bar" data-stage-bar>${renderPlayback(t)}${renderViewControls(t)}
          </div>
        </div>`;

const TABS = [
  ['source', 'tabSource'],
  ['specs', 'tabSpecs'],
  ['use', 'tabUse'],
];

const renderInspector = (t) => `
        <aside class="studio-panel" data-studio-inspector aria-labelledby="inspector-title">
          <p class="studio-announce" role="status" data-inspector-announce></p>
          <div class="panel-head">
            <h2 id="inspector-title" data-inspector-title></h2>
            <p class="panel-specs" data-inspector-specs></p>
            <p class="panel-summary" data-inspector-summary></p>
            <div class="inspector-actions">
              <button type="button" class="button button-primary" data-copy-asset-prompt>${t('studioCopyPrompt')}</button>
              <a class="button button-ghost" data-inspector-download></a>
            </div>
            <a class="panel-guide" data-inspector-guide></a>
          </div>
          <div class="inspector-tabs" role="tablist" aria-labelledby="inspector-title">
            ${TABS.map(
              ([id, key], i) =>
                `<button type="button" role="tab" id="tab-${id}" aria-controls="panel-${id}" tabindex="${i ? -1 : 0}" data-inspector-tab="${id}" aria-selected="${i === 0}">${t(key)}</button>`,
            ).join('')}
          </div>
          <div class="panel-body">
            <div class="panel-pane" role="tabpanel" id="panel-source" aria-labelledby="tab-source" data-panel-source>
              <div class="panel-source-bar">
                <code data-inspector-source-path></code>
                <div class="panel-source-actions">
                  <button type="button" class="tool" data-copy-asset-source disabled>${t('copySource')}</button>
                  <a class="tool" data-inspector-source-link>${t('openFile')}</a>
                  <button type="button" class="tool" data-source-retry hidden>${t('retry')}</button>
                </div>
              </div>
              <details class="camera-edit" data-camera-edit hidden>
                <summary>${t('cameraTitle')}</summary>
                <p>${t('cameraNote')}</p>
                <div class="camera-fields" data-camera-panel></div>
              </details>
              <pre class="panel-code" tabindex="0"><code data-inspector-code></code></pre>
            </div>
            <div class="panel-pane" role="tabpanel" id="panel-specs" aria-labelledby="tab-specs" data-panel-specs hidden>
              <dl class="specs-table" data-specs-table></dl>
              <h3>${t('specTags')}</h3>
              <div class="specs-tags" data-specs-tags></div>
            </div>
            <div class="panel-pane" role="tabpanel" id="panel-use" aria-labelledby="tab-use" data-panel-use hidden>
              <div class="use-snippets" data-use-snippets></div>
            </div>
          </div>
        </aside>`;

export const renderAssetsPage = ({ assets, catalog, config, locale = defaultLocale }) => {
  const messages = siteMessages(locale);
  const t = (key) => escapeHtml(messages[key]);
  const alternatives = localeRegistry.locales.map((option) => ({
    ...option,
    route: `${option.prefix}/assets/`,
  }));
  // The stage fills in when the script knows which asset the address names. The viewer is only
  // named here; it loads on the first request for a 3D view.
  const body = `
    <main id="main" class="studio" data-asset-studio data-studio-app data-studio-mode="gallery" data-locale="${locale.code}" data-prefix="${locale.prefix}" data-viewer-src="${assets.viewerJs}">${renderLibrary(t, messages, catalog, locale)}
      <section class="studio-detail" data-studio-stage tabindex="-1" aria-labelledby="inspector-title" hidden>${renderStage(t)}${renderInspector(t)}
      </section>
      <script type="application/json" id="asset-catalog-data">${JSON.stringify(catalog).replaceAll('<', '\\u003c')}</script>
    </main>
    <script defer src="${assets.studioJs}"></script>`;

  return pageShell({
    active: 'assets',
    assets,
    body,
    config,
    description: messages.studioSubtitle.replace('{count}', String(catalog.length)),
    path: `${locale.prefix}/assets/`,
    title: messages.studioTitle,
    locale,
    alternatives,
  });
};
