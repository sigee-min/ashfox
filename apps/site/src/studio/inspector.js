import { createCameraPanel } from './camera.js';
import { formatByteSize } from '../../../../scripts/landing/build/specs.js';
import { highlightAshfox } from './highlight.js';
import { buildAgentPrompt, buildUseSnippets } from './snippets.js';
import { copyAndFlash, is2dDomain, is3dDomain, resetCopyButton } from './state.js';

/** @typedef {{status: 'loading'} | {status: 'ready', text: string} | {status: 'error'}} SourceState */

const push3dSpecRows = (rows, meta, copy) => {
  if (Number.isFinite(meta.worldSize)) {
    rows.push([copy.specWorldSize || 'World Bounds', `${meta.worldSize} × ${meta.worldSize} m`]);
  }
  if (Number.isFinite(meta.chunks)) rows.push([copy.specChunks || 'Chunks', String(meta.chunks)]);
  if (Number.isFinite(meta.triangles)) {
    rows.push([copy.specTriangles || 'Triangles', String(meta.triangles)]);
  }
  if (Number.isFinite(meta.vertices)) {
    rows.push([copy.specVertices || 'Vertices', String(meta.vertices)]);
  }
  if (Array.isArray(meta.lods) && meta.lods.length) {
    rows.push([copy.specLods || 'LOD Levels', meta.lods.join(', ')]);
  }
  const clips = Array.isArray(meta.clips) ? meta.clips : [];
  if (clips.length) rows.push([copy.specMotions || 'Animations', clips.join(', ')]);
};

const push2dSpecRows = (rows, meta, copy) => {
  if (meta.width && meta.height) {
    rows.push([copy.specResolution || 'Resolution', `${meta.width} × ${meta.height}`]);
  }
  if (meta.spriteProfile) rows.push([copy.specProfile || 'Profile', meta.spriteProfile]);
  if (meta.nineSlice) {
    const ns = `${meta.nineSlice.top} / ${meta.nineSlice.right} / ${meta.nineSlice.bottom} / ${meta.nineSlice.left}`;
    rows.push([copy.specNineSlice || '9-Slice Insets', `${ns} px`]);
  }
};

const pushSoundSpecRows = (rows, meta, copy) => {
  if (Number.isFinite(meta.durationSec)) {
    rows.push([copy.specDuration || 'Duration', `${meta.durationSec.toFixed(2)}s`]);
  }
  if (meta.sampleRate) rows.push([copy.specSampleRate || 'Sample Rate', `${meta.sampleRate} Hz`]);
  if (meta.channels) rows.push([copy.specChannels || 'Channels', String(meta.channels)]);
  rows.push([copy.specLoop || 'Loop', meta.loop ? 'true' : 'false']);
};

const specRowsForEntry = (entry, copy) => {
  const m = entry.meta || {};
  const rows = [
    [copy.specDomain || 'Domain', entry.domain],
    [copy.specGenre || 'Genre', entry.genre || '—'],
    [copy.specCategory || 'Category', entry.category || '—'],
  ];
  if (is3dDomain(entry.domain)) push3dSpecRows(rows, m, copy);
  else if (is2dDomain(entry.domain)) push2dSpecRows(rows, m, copy);
  else if (entry.domain === 'sound') pushSoundSpecRows(rows, m, copy);
  rows.push([copy.specSize || 'Output Size', formatByteSize(m.byteLength)]);
  rows.push([copy.specSourcePath || 'Source Path', entry.sourcePath]);
  return rows;
};

const queryInspectorElements = (root) => ({
  camera: root.querySelector('[data-camera-panel]'),
  dock: root.querySelector('[data-studio-inspector]'),
  titleEl: root.querySelector('[data-inspector-title]'),
  // The live region announces only the selected title, never the source or snippets.
  announceEl: root.querySelector('[data-inspector-announce]'),
  specsEl: root.querySelector('[data-inspector-specs]'),
  summaryEl: root.querySelector('[data-inspector-summary]'),
  downloadEl: root.querySelector('[data-inspector-download]'),
  copyPromptBtn: root.querySelector('[data-copy-asset-prompt]'),
  srcPathEl: root.querySelector('[data-inspector-source-path]'),
  srcLinkEl: root.querySelector('[data-inspector-source-link]'),
  codeEl: root.querySelector('[data-inspector-code]'),
  copySourceBtn: root.querySelector('[data-copy-asset-source]'),
  retrySourceBtn: root.querySelector('[data-source-retry]'),
  rawToggleBtn: root.querySelector('[data-source-raw]'),
  specsTable: root.querySelector('[data-specs-table]'),
  specsTags: root.querySelector('[data-specs-tags]'),
  useList: root.querySelector('[data-use-snippets]'),
  tabBtns: [...root.querySelectorAll('[data-inspector-tab]')],
  panels: {
    source: root.querySelector('[data-panel-source]'),
    specs: root.querySelector('[data-panel-specs]'),
    use: root.querySelector('[data-panel-use]'),
  },
});

const renderSourceCode = (code, state, copy) => {
  const source = state.source;
  if (source.status === 'loading') code.textContent = copy.loadingSource || 'Loading…';
  else if (source.status === 'error') code.textContent = state.activeEntry?.sourcePath || '';
  else if (state.rawMode) code.textContent = source.text;
  else code.innerHTML = highlightAshfox(source.text);
};

const renderSourceView = (els, state, copy) => {
  const source = state.source;
  if (els.copySourceBtn) {
    els.copySourceBtn.disabled = source.status !== 'ready';
    if (els.copySourceBtn.disabled) resetCopyButton(els.copySourceBtn, copy.copy);
  }
  if (els.retrySourceBtn) els.retrySourceBtn.hidden = source.status !== 'error';
  if (els.codeEl) renderSourceCode(els.codeEl, state, copy);
  if (els.rawToggleBtn) {
    els.rawToggleBtn.setAttribute('aria-pressed', String(state.rawMode));
    els.rawToggleBtn.textContent = state.rawMode
      ? copy.sourceHighlighted || 'Highlight'
      : copy.sourceRaw || 'Raw';
  }
};

const renderSpecsPanel = (els, entry, copy, onFilterTag) => {
  if (els.specsTable) {
    els.specsTable.innerHTML = '';
    for (const [label, value] of specRowsForEntry(entry, copy)) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      els.specsTable.append(dt, dd);
    }
  }
  if (els.specsTags) {
    els.specsTags.innerHTML = '';
    for (const tag of entry.tags || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tag-chip';
      btn.dataset.specTag = tag;
      btn.textContent = `#${tag}`;
      btn.addEventListener('click', () => onFilterTag(tag));
      els.specsTags.append(btn);
    }
  }
};

const renderUsePanel = (els, entry, { lang, copy, agentGuideUrl }) => {
  if (!els.useList) return;
  els.useList.innerHTML = '';
  for (const snippet of buildUseSnippets(entry, lang, copy, agentGuideUrl)) {
    const card = document.createElement('div');
    card.className = 'use-card';
    const head = document.createElement('div');
    head.className = 'use-card-head';
    const title = document.createElement('strong');
    title.textContent = snippet.label;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'button button-ghost use-copy-btn';
    btn.dataset.copySnippet = snippet.id;
    btn.textContent = copy.copy;
    btn.addEventListener('click', () => copyAndFlash(btn, snippet.code, copy, copy.copy));
    head.append(title, btn);
    const pre = document.createElement('pre');
    pre.tabIndex = 0;
    const code = document.createElement('code');
    code.textContent = snippet.code;
    pre.append(code);
    card.append(head, pre);
    els.useList.append(card);
  }
};

const showCameraPanel = (els, state, entry, copy) => {
  const panel = els.camera;
  if (!panel || state.source.status !== 'ready' || entry.domain !== 'world') return;
  state.mountCameraPanel(state.source.text, (text) => {
    if (state.activeEntry !== entry) return;
    state.sourceCache.set(entry.sourceHref, text);
    state.source = { status: 'ready', text };
    renderSourceView(els, state, copy);
  });
  panel.hidden = false;
};

// Only the current request may publish its result or populate the success-only cache.
const loadSource = async (els, state, entry, copy) => {
  if (state.sourceCache.has(entry.sourceHref)) {
    state.source = { status: 'ready', text: state.sourceCache.get(entry.sourceHref) };
    showCameraPanel(els, state, entry, copy);
    renderSourceView(els, state, copy);
    return;
  }
  /** @type {SourceState} */
  const request = { status: 'loading' };
  state.source = request;
  renderSourceView(els, state, copy);

  /** @type {SourceState} */
  let result;
  try {
    const resp = await fetch(entry.sourceHref);
    result = resp.ok ? { status: 'ready', text: await resp.text() } : { status: 'error' };
  } catch {
    result = { status: 'error' };
  }
  if (state.source !== request) return;
  if (result.status === 'ready') state.sourceCache.set(entry.sourceHref, result.text);
  state.source = result;
  showCameraPanel(els, state, entry, copy);
  renderSourceView(els, state, copy);
};

const renderAssetInspector = async (els, state, entry, ctx) => {
  state.activeEntry = entry;
  if (els.camera) els.camera.hidden = true;
  resetCopyButton(els.copyPromptBtn, ctx.copy.studioCopyPrompt);
  resetCopyButton(els.copySourceBtn, ctx.copy.copy);
  if (!els.dock || !entry) {
    state.source = { status: 'loading' };
    renderSourceView(els, state, ctx.copy);
    return;
  }
  const { announceEl } = els;
  const title = entry.name?.[ctx.lang] || entry.name?.en || entry.id;
  if (els.titleEl) els.titleEl.textContent = title;
  if (announceEl) announceEl.textContent = title;
  if (els.specsEl) els.specsEl.textContent = entry.specs?.[ctx.lang] || entry.specs?.en || '';
  if (els.summaryEl)
    els.summaryEl.textContent = entry.summary?.[ctx.lang] || entry.summary?.en || '';
  if (els.downloadEl) els.downloadEl.href = entry.downloadHref;
  if (els.srcPathEl) els.srcPathEl.textContent = entry.sourcePath;
  if (els.srcLinkEl) els.srcLinkEl.href = entry.sourceHref;

  renderSpecsPanel(els, entry, ctx.copy, ctx.onFilterTag);
  renderUsePanel(els, entry, ctx);

  await loadSource(els, state, entry, ctx.copy);
};

const bindInspectorEvents = (els, state, { lang, copy, agentGuideUrl }, setTab) => {
  const activateTab = (button) => {
    setTab(button.dataset.inspectorTab);
    button.focus();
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
      let next;
      switch (event.key) {
        case 'ArrowRight':
          next = tabs[(index + 1) % tabs.length];
          break;
        case 'ArrowLeft':
          next = tabs.at(index - 1);
          break;
        case 'Home':
          next = tabs[0];
          break;
        case 'End':
          next = tabs.at(-1);
          break;
        default:
          return;
      }
      event.preventDefault();
      activateTab(next);
    });
  }
  els.rawToggleBtn?.addEventListener('click', () => {
    state.rawMode = !state.rawMode;
    renderSourceView(els, state, copy);
  });
  els.copyPromptBtn?.addEventListener('click', () => {
    const entry = state.activeEntry;
    if (!entry) return;
    return copyAndFlash(
      els.copyPromptBtn,
      buildAgentPrompt(entry, lang, agentGuideUrl),
      copy,
      copy.studioCopyPrompt,
    );
  });
  els.copySourceBtn?.addEventListener('click', () => {
    const source = state.source;
    if (source.status !== 'ready') return;
    return copyAndFlash(els.copySourceBtn, source.text, copy, copy.copy);
  });
  els.retrySourceBtn?.addEventListener('click', () => {
    if (state.source.status !== 'error' || !state.activeEntry) return;
    return loadSource(els, state, state.activeEntry, copy);
  });
};

export const initInspector = (root, { lang, copy, onFilterTag }) => {
  const els = queryInspectorElements(root);
  const ctx = {
    lang,
    copy,
    onFilterTag,
    agentGuideUrl: els.dock && document.body.dataset.agentGuideUrl,
  };
  const state = {
    /** @type {Map<string, string>} */
    sourceCache: new Map(),
    mountCameraPanel: createCameraPanel(els.camera),
    activeEntry: null,
    /** @type {SourceState} */
    source: { status: 'loading' },
    rawMode: false,
  };
  const setTab = (tabName) => {
    for (const btn of els.tabBtns) {
      const selected = btn.dataset.inspectorTab === tabName;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
    }
    for (const [key, panel] of Object.entries(els.panels)) {
      if (panel) panel.hidden = key !== tabName;
    }
  };

  bindInspectorEvents(els, state, ctx, setTab);
  setTab('source');
  renderSourceView(els, state, copy);

  return {
    render: (entry) => renderAssetInspector(els, state, entry, ctx),
    setTab,
  };
};
