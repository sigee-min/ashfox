import { createCameraPanel } from './camera.js';
import { formatByteSize } from '../../../../scripts/landing/build/specs.js';
import { downloadWorldZip } from '../../../../packages/library/sdk/three/core/worldDelivery.ts';
import { highlightAshfox } from './highlight.js';
import { buildAgentPrompt, buildUseSnippets } from './snippets.js';
import { copyAndFlash, is2dDomain, is3dDomain, resetCopyButton } from './state.js';

const mk = (tag, text, className) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};

const specRowsForEntry = (entry, copy) => {
  const m = entry.meta || {};
  const ns = m.nineSlice;
  const domainRows = is3dDomain(entry.domain)
    ? [
        [
          Number.isFinite(m.worldSize),
          copy.specWorldSize || 'World Bounds',
          `${m.worldSize} × ${m.worldSize} m`,
        ],
        [Number.isFinite(m.chunks), copy.specChunks || 'Chunks', String(m.chunks)],
        [Number.isFinite(m.triangles), copy.specTriangles || 'Triangles', String(m.triangles)],
        [Number.isFinite(m.vertices), copy.specVertices || 'Vertices', String(m.vertices)],
        [Array.isArray(m.lods) && m.lods.length, copy.specLods || 'LOD Levels', m.lods?.join(', ')],
        [
          Array.isArray(m.clips) && m.clips.length,
          copy.specMotions || 'Animations',
          m.clips?.join(', '),
        ],
      ]
    : is2dDomain(entry.domain)
      ? [
          [m.width && m.height, copy.specResolution || 'Resolution', `${m.width} × ${m.height}`],
          [m.spriteProfile, copy.specProfile || 'Profile', m.spriteProfile],
          [
            ns,
            copy.specNineSlice || '9-Slice Insets',
            ns ? `${ns.top} / ${ns.right} / ${ns.bottom} / ${ns.left} px` : '',
          ],
        ]
      : entry.domain === 'sound'
        ? [
            [
              Number.isFinite(m.durationSec),
              copy.specDuration || 'Duration',
              `${m.durationSec?.toFixed(2)}s`,
            ],
            [m.sampleRate, copy.specSampleRate || 'Sample Rate', `${m.sampleRate} Hz`],
            [m.channels, copy.specChannels || 'Channels', String(m.channels)],
            [true, copy.specLoop || 'Loop', m.loop ? 'true' : 'false'],
          ]
        : [];
  return [
    [copy.specDomain || 'Domain', entry.domain],
    [copy.specGenre || 'Genre', entry.genre || '—'],
    [copy.specCategory || 'Category', entry.category || '—'],
    ...domainRows.filter(([ok]) => ok).map(([, label, value]) => [label, value]),
    [copy.specSize || 'Output Size', formatByteSize(m.byteLength)],
    [copy.specSourcePath || 'Source Path', entry.sourcePath],
  ];
};

export const initInspector = (root, { lang, copy, onFilterTag }) => {
  const q = (s) => root.querySelector(s);
  const els = {
    camera: q('[data-camera-panel]'),
    dock: q('[data-studio-inspector]'),
    titleEl: q('[data-inspector-title]'),
    // The live region announces only the selected title, never the source or snippets.
    announceEl: q('[data-inspector-announce]'),
    specsEl: q('[data-inspector-specs]'),
    summaryEl: q('[data-inspector-summary]'),
    downloadEl: q('[data-inspector-download]'),
    copyPromptBtn: q('[data-copy-asset-prompt]'),
    srcPathEl: q('[data-inspector-source-path]'),
    srcLinkEl: q('[data-inspector-source-link]'),
    codeEl: q('[data-inspector-code]'),
    copySourceBtn: q('[data-copy-asset-source]'),
    retrySourceBtn: q('[data-source-retry]'),
    rawToggleBtn: q('[data-source-raw]'),
    specsTable: q('[data-specs-table]'),
    specsTags: q('[data-specs-tags]'),
    useList: q('[data-use-snippets]'),
    tabBtns: [...root.querySelectorAll('[data-inspector-tab]')],
    panels: {
      source: q('[data-panel-source]'),
      specs: q('[data-panel-specs]'),
      use: q('[data-panel-use]'),
    },
  };
  const agentGuideUrl = els.dock && document.body.dataset.agentGuideUrl;
  const sourceCache = new Map();
  const mountCameraPanel = createCameraPanel(els.camera);
  let activeEntry = null;
  let source = { status: 'loading' };
  let rawMode = false;
  let zipAbort = null;
  const downloadLabel = `${copy.studioDownload || 'Download'} ↓`;

  const syncDownloadAction = (entry) => {
    if (!els.downloadEl) return;
    els.downloadEl.removeAttribute('aria-busy');
    els.downloadEl.textContent = downloadLabel;
    if (entry.domain === 'world') {
      els.downloadEl.removeAttribute('href');
      els.downloadEl.removeAttribute('download');
      els.downloadEl.setAttribute('role', 'button');
      els.downloadEl.tabIndex = 0;
      els.downloadEl.dataset.worldDelivery = entry.deliveryHref || '';
    } else {
      delete els.downloadEl.dataset.worldDelivery;
      els.downloadEl.removeAttribute('role');
      els.downloadEl.removeAttribute('tabindex');
      els.downloadEl.href = entry.downloadHref || '';
      els.downloadEl.setAttribute('download', '');
    }
  };

  const triggerWorldDownload = async () => {
    const entry = activeEntry;
    const deliveryHref = entry?.deliveryHref;
    if (!entry || entry.domain !== 'world' || !deliveryHref || zipAbort) return;
    const controller = new AbortController();
    zipAbort = controller;
    els.downloadEl.setAttribute('aria-busy', 'true');
    try {
      await downloadWorldZip(deliveryHref, {
        filename: `${entry.id.replaceAll('_', '-')}.zip`,
        signal: controller.signal,
        onProgress: (ratio) => {
          if (zipAbort === controller) {
            els.downloadEl.textContent = `${copy.studioDownload || 'Download'} ${Math.round(ratio * 100)}%`;
          }
        },
      });
    } catch (err) {
      if (err?.name !== 'AbortError' && zipAbort === controller) {
        els.downloadEl.textContent = copy.retry || 'Retry';
        return;
      }
    } finally {
      if (zipAbort === controller) {
        zipAbort = null;
        els.downloadEl.removeAttribute('aria-busy');
      }
    }
    if (activeEntry === entry && els.downloadEl.textContent !== (copy.retry || 'Retry')) {
      els.downloadEl.textContent = downloadLabel;
    }
  };

  els.downloadEl?.addEventListener('click', (event) => {
    if (activeEntry?.domain !== 'world') return;
    event.preventDefault();
    void triggerWorldDownload();
  });
  els.downloadEl?.addEventListener('keydown', (event) => {
    if (activeEntry?.domain !== 'world') return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    void triggerWorldDownload();
  });

  const renderSourceView = () => {
    if (els.copySourceBtn) {
      els.copySourceBtn.disabled = source.status !== 'ready';
      if (els.copySourceBtn.disabled) resetCopyButton(els.copySourceBtn, copy.copy);
    }
    if (els.retrySourceBtn) els.retrySourceBtn.hidden = source.status !== 'error';
    if (els.codeEl) {
      if (source.status === 'loading') els.codeEl.textContent = copy.loadingSource || 'Loading…';
      else if (source.status === 'error') els.codeEl.textContent = activeEntry?.sourcePath || '';
      else if (rawMode) els.codeEl.textContent = source.text;
      else els.codeEl.innerHTML = highlightAshfox(source.text);
    }
    if (els.rawToggleBtn) {
      els.rawToggleBtn.setAttribute('aria-pressed', String(rawMode));
      els.rawToggleBtn.textContent = rawMode
        ? copy.sourceHighlighted || 'Highlight'
        : copy.sourceRaw || 'Raw';
    }
  };

  const showCameraPanel = (entry) => {
    if (!els.camera || source.status !== 'ready' || entry.domain !== 'world') return;
    mountCameraPanel(source.text, (text) => {
      if (activeEntry !== entry) return;
      sourceCache.set(entry.sourceHref, text);
      source = { status: 'ready', text };
      renderSourceView();
    });
    els.camera.hidden = false;
  };

  // Only the current request may publish its result or populate the success-only cache.
  const loadSource = async (entry) => {
    if (sourceCache.has(entry.sourceHref)) {
      source = { status: 'ready', text: sourceCache.get(entry.sourceHref) };
      showCameraPanel(entry);
      renderSourceView();
      return;
    }
    const request = { status: 'loading' };
    source = request;
    renderSourceView();
    let result;
    try {
      const resp = await fetch(entry.sourceHref);
      result = resp.ok ? { status: 'ready', text: await resp.text() } : { status: 'error' };
    } catch {
      result = { status: 'error' };
    }
    if (source !== request) return;
    if (result.status === 'ready') sourceCache.set(entry.sourceHref, result.text);
    source = result;
    showCameraPanel(entry);
    renderSourceView();
  };

  const setTab = (tabName) => {
    for (const btn of els.tabBtns) {
      const selected = btn.dataset.inspectorTab === tabName;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
    }
    for (const [key, panel] of Object.entries(els.panels))
      if (panel) panel.hidden = key !== tabName;
  };

  const activateTab = (btn) => {
    setTab(btn.dataset.inspectorTab);
    btn.focus();
  };
  for (const [index, btn] of els.tabBtns.entries()) {
    btn.addEventListener('click', () => activateTab(btn));
    btn.addEventListener('keydown', (event) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      const tabs = els.tabBtns;
      const next = {
        ArrowRight: tabs[(index + 1) % tabs.length],
        ArrowLeft: tabs.at(index - 1),
        Home: tabs[0],
        End: tabs.at(-1),
      }[event.key];
      if (!next) return;
      event.preventDefault();
      activateTab(next);
    });
  }
  els.rawToggleBtn?.addEventListener('click', () => {
    rawMode = !rawMode;
    renderSourceView();
  });
  els.copyPromptBtn?.addEventListener(
    'click',
    () =>
      activeEntry &&
      copyAndFlash(
        els.copyPromptBtn,
        buildAgentPrompt(activeEntry, lang, agentGuideUrl),
        copy,
        copy.studioCopyPrompt,
      ),
  );
  els.copySourceBtn?.addEventListener(
    'click',
    () =>
      source.status === 'ready' && copyAndFlash(els.copySourceBtn, source.text, copy, copy.copy),
  );
  els.retrySourceBtn?.addEventListener(
    'click',
    () => source.status === 'error' && activeEntry && loadSource(activeEntry),
  );

  setTab('source');
  renderSourceView();

  return {
    setTab,
    render: async (entry) => {
      zipAbort?.abort();
      zipAbort = null;
      activeEntry = entry;
      if (els.camera) els.camera.hidden = true;
      resetCopyButton(els.copyPromptBtn, copy.studioCopyPrompt);
      resetCopyButton(els.copySourceBtn, copy.copy);
      if (!els.dock || !entry) {
        source = { status: 'loading' };
        renderSourceView();
        return;
      }
      const title = entry.name?.[lang] || entry.name?.en || entry.id;
      if (els.titleEl) els.titleEl.textContent = title;
      if (els.announceEl) els.announceEl.textContent = title;
      if (els.specsEl) els.specsEl.textContent = entry.specs?.[lang] || entry.specs?.en || '';
      if (els.summaryEl)
        els.summaryEl.textContent = entry.summary?.[lang] || entry.summary?.en || '';
      syncDownloadAction(entry);
      if (els.srcPathEl) els.srcPathEl.textContent = entry.sourcePath;
      if (els.srcLinkEl) els.srcLinkEl.href = entry.sourceHref;
      if (els.specsTable) {
        els.specsTable.replaceChildren(
          ...specRowsForEntry(entry, copy).flatMap(([label, value]) => [
            mk('dt', label),
            mk('dd', value),
          ]),
        );
      }
      if (els.specsTags) {
        els.specsTags.replaceChildren(
          ...(entry.tags || []).map((tag) => {
            const btn = mk('button', `#${tag}`, 'tag-chip');
            btn.type = 'button';
            btn.dataset.specTag = tag;
            btn.addEventListener('click', () => onFilterTag(tag));
            return btn;
          }),
        );
      }
      if (els.useList) {
        els.useList.replaceChildren(
          ...buildUseSnippets(entry, lang, copy, agentGuideUrl).map((snippet) => {
            const card = mk('div', undefined, 'use-card');
            const head = mk('div', undefined, 'use-card-head');
            const btn = mk('button', copy.copy, 'button button-ghost use-copy-btn');
            btn.type = 'button';
            btn.dataset.copySnippet = snippet.id;
            btn.addEventListener('click', () => copyAndFlash(btn, snippet.code, copy, copy.copy));
            head.append(mk('strong', snippet.label), btn);
            const pre = mk('pre');
            pre.tabIndex = 0;
            pre.append(mk('code', snippet.code));
            card.append(head, pre);
            return card;
          }),
        );
      }
      await loadSource(entry);
    },
  };
};
