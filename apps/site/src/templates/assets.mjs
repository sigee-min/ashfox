import { escapeHtml } from '@ashfox/internal-contracts';
import { formatThumbAttrs } from '../../../../scripts/landing/viewer/thumbSpec.js';
import { defaultLocale, localeRegistry } from '../locales.mjs';
import { siteMessages } from '../messages.mjs';
import { PAGE_SIZE } from '../studio/gallery.js';
import { NINE_SLICE_PREVIEW_BOUNDS } from '../studio/stage2d.js';
import { pageShell } from './shell.mjs';

import { DOMAINS as DOMAIN_ORDER } from '../studio/state.js';

const domainCounts = (catalog) => {
  const counts = {
    all: catalog.length,
    model: 0,
    structure: 0,
    world: 0,
    vfx: 0,
    sprite: 0,
    tile: 0,
    sound: 0,
  };
  for (const item of catalog) counts[item.domain] = (counts[item.domain] || 0) + 1;
  return counts;
};

const domainLabel = (t, domain) => {
  const map = {
    all: t('studioAll'),
    model: t('studioModels'),
    structure: t('studioStructures'),
    world: t('studioWorlds'),
    vfx: t('studioVfx'),
    sprite: t('studioSprites'),
    tile: t('studioTiles'),
    sound: t('studioSounds'),
  };
  return map[domain] || escapeHtml(domain);
};

const thumbSource = (entry) => {
  if (entry.domain === 'sound' || entry.domain === 'sprite' || entry.domain === 'tile') {
    return entry.thumbHref || entry.outputHref;
  }
  return entry.thumbHref || '';
};

const thumbClass = (domain) => {
  if (domain === 'sprite' || domain === 'tile') return 'thumb-pixel';
  if (domain === 'sound') return 'thumb-wave';
  return 'thumb-3d';
};

const THREE_D_DOMAINS = new Set(['model', 'structure', 'vfx', 'world']);

const renderThumbImg = (entry, lang) => {
  const src = thumbSource(entry);
  const is3d = THREE_D_DOMAINS.has(entry.domain);
  if (!src && !is3d) return `<span class="thumb-fallback">${escapeHtml(entry.domain)}</span>`;
  const alt = escapeHtml(entry.name?.[lang] || entry.name?.en || entry.id);
  const threeDAttrs = is3d ? formatThumbAttrs(entry, escapeHtml) : '';
  // Hide unactivated prebuilt images from the viewer's initial client-render observer.
  const srcAttr = !src
    ? ' data-thumb-pending="true"'
    : is3d
      ? ` data-thumb-png="${escapeHtml(src)}" hidden`
      : ` src="${escapeHtml(src)}" loading="lazy"`;
  return `<img class="${thumbClass(entry.domain)}"${srcAttr} alt="${alt}"${threeDAttrs}>`;
};

const renderDomainTabs = (t, counts) =>
  DOMAIN_ORDER.map(
    (id, index) =>
      `<button type="button" class="studio-chip" data-domain-tab="${id}" aria-pressed="${String(index === 0)}">${domainLabel(t, id)} <span class="tab-count">${counts[id] || 0}</span></button>`,
  ).join('');

const renderGalleryCards = (catalog, t, lang) =>
  catalog
    .map((entry, index) => {
      const title = escapeHtml(entry.name?.[lang] || entry.name?.en || entry.id);
      const specs = escapeHtml(entry.specs?.[lang] || entry.specs?.en || '');
      return `
      <button type="button" class="asset-card" data-gallery-card="${escapeHtml(entry.id)}" data-domain="${escapeHtml(entry.domain)}" title="${specs}"${index >= PAGE_SIZE ? ' hidden' : ''}>
        <span class="asset-card-media">${renderThumbImg(entry, lang)}</span>
        <span class="asset-card-body">
          <strong>${title}</strong>
          <span class="asset-card-kicker">${domainLabel(t, entry.domain)}</span>
        </span>
      </button>`;
    })
    .join('');

const segmented = (label, attr, options, active, groupAttrs = '') => `
            <div class="segmented-strip" role="group" aria-label="${label}"${groupAttrs}>
              ${options
                .map(
                  ([value, text]) =>
                    `<button type="button" ${attr}="${value}"${active === undefined ? '' : ` aria-pressed="${String(value === active)}"`}>${text}</button>`,
                )
                .join('')}
            </div>`;

const render3dStage = (t) => `
      <div class="studio-3d" data-stage-3d hidden>
        <div class="studio-3d-host" data-inspector-3d></div>
        <div class="studio-loading" data-stage-loading hidden>
          <span class="studio-spinner" aria-hidden="true"></span>
          <div class="studio-loading-track"><div class="studio-loading-fill" data-stage-progress></div></div>
          <span>${t('stageLoading')}</span>
        </div>
        <div class="hud-top" data-hud-3d>
          <div class="hud-pill">
            <button type="button" data-hud-wireframe aria-pressed="false" title="W">${t('hudWireframe')}</button>
            <button type="button" data-hud-grid aria-pressed="true" title="G">${t('hudGrid')}</button>
            <button type="button" data-hud-rotate aria-pressed="false">${t('hudRotate')}</button>
          </div>
          <details class="hud-menu" data-hud-menu>
            <summary>${t('hudView')}</summary>
            <div class="hud-menu-panel">
              <span class="hud-menu-label">${t('hudBackdrop')}</span>
              ${segmented(
                t('hudBackdrop'),
                'data-hud-backdrop',
                [
                  ['obsidian', t('backdropObsidian')],
                  ['slate', t('backdropSlate')],
                  ['light', t('backdropLight')],
                ],
                'obsidian',
              )}
              <span class="hud-menu-label">${t('hudCamera')}</span>
              ${segmented(
                t('hudCamera'),
                'data-hud-cam-mode',
                [
                  ['orbit', t('camModeOrbit')],
                  ['fly', t('camModeFly')],
                ],
                'orbit',
              )}
              ${segmented(t('hudCamera'), 'data-hud-cam', [
                ['iso', t('camIso')],
                ['front', t('camFront')],
                ['side', t('camSide')],
                ['top', t('camTop')],
                ['reset', t('camReset')],
              ])}
              <div class="hud-menu-lod" data-hud-lod-wrap hidden>
                <span class="hud-menu-label">${t('hudLod')}</span>
                ${segmented(
                  t('hudLod'),
                  'data-hud-lod',
                  [
                    ['auto', t('lodAuto')],
                    ['LOD0', '0'],
                    ['LOD1', '1'],
                    ['LOD2', '2'],
                  ],
                  'auto',
                )}
              </div>
            </div>
          </details>
          <button type="button" class="hud-icon" data-hud-fullscreen title="${t('hudFullscreen')} (F)" aria-label="${t('hudFullscreen')}">⤢</button>
        </div>
        <span class="hud-tris" data-hud-tris hidden></span>
        <div class="spectator-hud" data-spectator-hud hidden>
          <span class="spectator-badge" data-spectator-lock-hint>${t('spectatorClickHint')}</span>
          <span class="spectator-speed" data-spectator-speed>1.0x</span>
          <span class="spectator-keys">${t('spectatorControlsHint')}</span>
        </div>
        <div class="motion-bar" data-motion-bar hidden>
          <button type="button" class="motion-play" data-motion-play aria-pressed="true">⏸ ${t('motionPause')}</button>
          <div class="motion-clips" data-motion-clips></div>
          <input class="motion-scrub" type="range" min="0" max="1000" value="0" data-motion-scrub aria-label="${t('motionTimeline')}">
          ${segmented(
            t('motionSpeed'),
            'data-motion-speed',
            [
              ['0.5', '0.5x'],
              ['1', '1x'],
              ['2', '2x'],
            ],
            '1',
          )}
          <button type="button" class="motion-play" data-vfx-replay hidden>↻ ${t('motionReplay')}</button>
        </div>
      </div>`;

const render2dStage = (t) => {
  const { width, height } = NINE_SLICE_PREVIEW_BOUNDS;
  return `
      <div class="studio-2d" data-stage-2d data-backdrop="checker" hidden>
        <div class="hud-top">
          ${segmented(
            t('hudBackdrop'),
            'data-2d-backdrop',
            [
              ['checker', t('backdropChecker')],
              ['obsidian', t('backdropObsidian')],
              ['light', t('backdropLight')],
            ],
            'checker',
          )}
          ${segmented(
            t('pixelZoom'),
            'data-2d-zoom',
            [
              ['1', '1x'],
              ['4', '4x'],
              ['8', '8x'],
            ],
            '4',
            ' data-2d-canvas-controls hidden',
          )}
          <div class="hud-pill" data-2d-canvas-controls hidden>
            <button type="button" data-2d-grid aria-pressed="false">${t('pixelGrid')}</button>
            <button type="button" data-2d-tile-toggle aria-pressed="true" hidden>${t('studioToggleTile')}</button>
          </div>
        </div>
        <div class="studio-2d-viewport">
          <div class="studio-2d-canvas" data-2d-canvas-wrap>
            <img class="inspector-sprite-preview" data-inspector-sprite hidden alt="">
            <div class="inspector-tile-grid" data-inspector-tile hidden></div>
          </div>
          <div class="nineslice-stage" data-nineslice-stage hidden>
            <div class="nineslice-viewport">
              <div class="nineslice-box" data-nineslice-box>
                <span class="nineslice-caption">${t('nineSliceLabel')}</span>
                <button type="button" class="nineslice-handle" data-nineslice-handle aria-label="${t('nineSliceLabel')}"></button>
              </div>
            </div>
            <div class="nineslice-toolbar">
              <label>${t('nineSliceWidth')} <input type="range" min="${width.min}" max="${width.max}" value="${width.defaultValue}" data-nineslice-width></label>
              <label>${t('nineSliceHeight')} <input type="range" min="${height.min}" max="${height.max}" value="${height.defaultValue}" data-nineslice-height></label>
              <span class="nineslice-meta" data-nineslice-size>${width.defaultValue} × ${height.defaultValue}px</span>
              <span class="nineslice-meta">${t('nineSliceInsets')} <strong data-nineslice-insets></strong></span>
            </div>
          </div>
          <div class="crosshair-stage" data-crosshair-stage hidden>
            ${segmented(
              t('hudBackdrop'),
              'data-crosshair-bg',
              [
                ['dark', t('crosshairDark')],
                ['light', t('crosshairLight')],
                ['hud', t('crosshairHud')],
              ],
              'hud',
            )}
            <div class="crosshair-preview" data-crosshair-preview data-crosshair-theme="hud">
              <img data-crosshair-img alt="">
            </div>
          </div>
        </div>
      </div>`;
};

const renderAudioStage = (t) => `
      <div class="studio-audio" data-stage-audio hidden>
        <div class="audio-card">
          <canvas class="audio-wave-canvas" data-audio-canvas width="720" height="200" aria-label="${t('waveAlt')}"></canvas>
          <audio data-studio-audio preload="none" hidden></audio>
          <div class="audio-controls">
            <button type="button" class="button button-primary" data-audio-play aria-pressed="false">▶ ${t('motionPlay')}</button>
            <button type="button" class="button button-ghost" data-audio-loop aria-pressed="false">${t('audioLoop')}</button>
            <div class="segmented-strip" data-audio-variants hidden>
              <button type="button" data-audio-variant="base" aria-pressed="true">${t('audioBase')}</button>
              <button type="button" data-audio-variant="alternate" aria-pressed="false">${t('audioAlt')}</button>
            </div>
            <span class="audio-time" data-audio-time>0:00 / 0:00</span>
          </div>
        </div>
      </div>`;

const renderInspector = (t, initial, locale) => `
      <aside class="studio-panel" data-studio-inspector>
        <p class="studio-announce" role="status" aria-live="polite" data-inspector-announce></p>
        <div class="panel-head">
          <h2 id="inspector-title" data-inspector-title>${escapeHtml(initial.name?.[locale.code] || initial.name?.en || '')}</h2>
          <p class="panel-specs" data-inspector-specs>${escapeHtml(initial.specs?.[locale.code] || initial.specs?.en || '')}</p>
          <p class="panel-summary" data-inspector-summary>${escapeHtml(initial.summary?.[locale.code] || initial.summary?.en || '')}</p>
          <div class="inspector-actions">
            <a class="button button-primary" data-inspector-download href="${escapeHtml(initial.outputHref)}" download>${t('studioDownload')} ↓</a>
            <button type="button" class="button button-ghost" data-copy-asset-prompt>${t('studioCopyPrompt')}</button>
          </div>
        </div>
        <div class="inspector-tabs" role="tablist" aria-labelledby="inspector-title">
          <button type="button" role="tab" id="tab-source" aria-controls="panel-source" tabindex="0" data-inspector-tab="source" aria-selected="true">${t('tabSource')}</button>
          <button type="button" role="tab" id="tab-specs" aria-controls="panel-specs" tabindex="-1" data-inspector-tab="specs" aria-selected="false">${t('tabSpecs')}</button>
          <button type="button" role="tab" id="tab-use" aria-controls="panel-use" tabindex="-1" data-inspector-tab="use" aria-selected="false">${t('tabUse')}</button>
        </div>
        <div class="panel-body">
          <div class="panel-pane" role="tabpanel" id="panel-source" aria-labelledby="tab-source" data-panel-source>
            <div data-camera-panel hidden></div>
            <div class="panel-source-bar">
              <code data-inspector-source-path>${escapeHtml(initial.sourcePath)}</code>
              <div class="panel-source-actions">
                <button type="button" data-source-raw aria-pressed="false">${t('sourceRaw')}</button>
                <button type="button" data-copy-asset-source disabled>${t('copy')}</button>
                <button type="button" data-source-retry hidden>${t('retry')}</button>
                <a data-inspector-source-link href="${escapeHtml(initial.sourceHref)}">${t('fullSource')} ↗</a>
              </div>
            </div>
            <pre class="panel-code" tabindex="0"><code data-inspector-code>${t('loadingSource')}</code></pre>
          </div>
          <div class="panel-pane" role="tabpanel" id="panel-specs" aria-labelledby="tab-specs" data-panel-specs hidden>
            <dl class="specs-table" data-specs-table></dl>
            <div class="specs-tags-wrap">
              <h4>${t('specTags')}</h4>
              <div class="specs-tags" data-specs-tags></div>
            </div>
          </div>
          <div class="panel-pane" role="tabpanel" id="panel-use" aria-labelledby="tab-use" data-panel-use hidden>
            <div class="use-snippets" data-use-snippets></div>
          </div>
        </div>
      </aside>`;

export const renderAssetsPage = ({ assets, catalog, config, locale = defaultLocale }) => {
  const messages = siteMessages(locale);
  const t = (key) => escapeHtml(messages[key]);
  const counts = domainCounts(catalog);
  const initial = catalog[0] || {
    id: '',
    name: { en: '', ko: '' },
    specs: { en: '', ko: '' },
    summary: { en: '', ko: '' },
    outputHref: '',
    sourcePath: '',
    sourceHref: '',
  };
  const alternatives = localeRegistry.locales.map((option) => ({
    ...option,
    route: `${option.prefix}/assets/`,
  }));
  // The shell module installs readiness first; Studio must execute before the viewer request settles.
  const body = `
    <main id="main" class="studio" data-asset-studio data-studio-app data-studio-mode="gallery" data-locale="${locale.code}">
      <header class="studio-head" data-studio-topbar>
        <div class="studio-bar">
          <h1 class="studio-title">${t('studioTitle')} <span class="studio-count" data-catalog-count>${counts.all} ${t('studioCountLabel')}</span></h1>
          <div class="studio-chips" role="group" aria-label="${t('studioFilterLabel')}">
            ${renderDomainTabs(t, counts)}
          </div>
          <div class="studio-tools">
            <label class="studio-select" data-genre-wrap hidden>
              <select data-genre-select aria-label="${t('studioGenreLabel')}"></select>
            </label>
            <label class="studio-search">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="m10.5 10.5 3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
              <input type="search" data-studio-search placeholder="${t('studioSearchPlaceholder')}" aria-label="${t('studioSearchPlaceholder')}">
              <kbd>/</kbd>
            </label>
          </div>
        </div>
      </header>

      <section class="studio-gallery" data-studio-gallery>
        <div class="asset-grid" data-studio-gallery-grid>
          ${renderGalleryCards(catalog, t, locale.code)}
        </div>
        <nav class="studio-pager" data-gallery-pager aria-label="${t('studioPagerLabel')}"></nav>
        <div class="studio-empty" data-gallery-empty hidden>
          <h2>${t('studioEmptyTitle')}</h2>
          <p>${t('studioEmptyBody')}</p>
          <button type="button" class="button button-primary" data-gallery-reset>${t('studioResetFilters')}</button>
        </div>
      </section>

      <section class="studio-detail" data-studio-stage hidden>
        <div class="detail-stage" data-detail-stage>
          <nav class="detail-nav" aria-label="${t('studioTitle')}">
            <button type="button" class="detail-back" data-studio-back>← ${t('studioBack')}</button>
            <div class="detail-step">
              <button type="button" data-studio-step="-1" aria-label="${t('studioPrev')}">‹</button>
              <span class="detail-position" data-studio-position></span>
              <button type="button" data-studio-step="1" aria-label="${t('studioNext')}">›</button>
            </div>
          </nav>
          ${render3dStage(t)}
          ${render2dStage(t)}
          ${renderAudioStage(t)}
        </div>
        ${renderInspector(t, initial, locale)}
      </section>

      <script type="application/json" id="asset-catalog-data">${JSON.stringify(catalog).replaceAll('<', '\\u003c')}</script>
    </main>
    ${assets.studioJs ? `<script defer src="${assets.studioJs}"></script>` : ''}
    <script defer src="${assets.viewerJs}"></script>`;

  return pageShell({
    active: 'assets',
    assets,
    body,
    config,
    description: String(messages.studioSubtitle || '').replace('{count}', String(counts.all)),
    path: `${locale.prefix}/assets/`,
    title: messages.studioTitle,
    locale,
    alternatives,
  });
};
