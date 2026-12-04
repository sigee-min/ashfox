import { highlightAshfox } from './highlight.js';
import { buildAgentPrompt, buildUseSnippets } from './snippets.js';
import { copyText, flashButtonLabel, is2dDomain, is3dDomain } from './state.js';
import { stdlibDomainLabel } from './stdlibState.js';

const formatBytes = (byteLength) => {
  if (!Number.isFinite(byteLength) || byteLength <= 0) return '—';
  if (byteLength < 1024) return `${byteLength} B`;
  return `${(byteLength / 1024).toFixed(1)} KB`;
};

const push3dSpecRows = (rows, entry, meta, copy) => {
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
  const clips = meta.clips?.length ? meta.clips : entry.motions || [];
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
  if (is3dDomain(entry.domain)) push3dSpecRows(rows, entry, m, copy);
  else if (is2dDomain(entry.domain)) push2dSpecRows(rows, m, copy);
  else if (entry.domain === 'sound') pushSoundSpecRows(rows, m, copy);
  if (Number.isFinite(m.byteLength)) {
    rows.push([copy.specSize || 'Output Size', formatBytes(m.byteLength)]);
  }
  rows.push([copy.specSourcePath || 'Source Path', entry.sourcePath]);
  return rows;
};

const queryInspectorElements = (root) => ({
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
  rawToggleBtn: root.querySelector('[data-source-raw]'),
  specsTable: root.querySelector('[data-specs-table]'),
  specsTags: root.querySelector('[data-specs-tags]'),
  useList: root.querySelector('[data-use-snippets]'),
  tabBarEl: root.querySelector('.inspector-tabs'),
  actionsEl: root.querySelector('.inspector-actions'),
  tabBtns: [...root.querySelectorAll('[data-inspector-tab]')],
  panels: {
    source: root.querySelector('[data-panel-source]'),
    specs: root.querySelector('[data-panel-specs]'),
    use: root.querySelector('[data-panel-use]'),
  },
});

const renderSourceView = (els, state, copy) => {
  if (!els.codeEl) return;
  if (state.rawMode) els.codeEl.textContent = state.activeSourceText;
  else els.codeEl.innerHTML = highlightAshfox(state.activeSourceText);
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

const renderUsePanel = (els, entry, lang, copy) => {
  if (!els.useList) return;
  els.useList.innerHTML = '';
  for (const snippet of buildUseSnippets(entry, lang, copy)) {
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
    btn.textContent = copy.copy || 'Copy';
    btn.addEventListener('click', async () => {
      try {
        await copyText(snippet.code);
        flashButtonLabel(btn, copy.copied || 'Copied', copy.copy || 'Copy');
      } catch {}
    });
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

const setStdlibChrome = (els, isStdlib) => {
  if (els.actionsEl) els.actionsEl.hidden = isStdlib;
  if (els.tabBarEl) els.tabBarEl.hidden = isStdlib;
  if (els.srcLinkEl) els.srcLinkEl.hidden = isStdlib;
};

const renderStdlibInspector = (els, state, entry, copy, setTab) => {
  state.activeEntry = null;
  state.fetchToken += 1;
  if (!els.dock || !entry) return;
  setStdlibChrome(els, true);
  setTab('source');
  const { announceEl } = els;
  if (els.titleEl) els.titleEl.textContent = entry.specifier;
  if (announceEl) announceEl.textContent = entry.specifier;
  if (els.specsEl) {
    els.specsEl.textContent = String(
      copy.stdlibSpecSummary || '{domain} · {category} · {exports} exports · {params} params',
    )
      .replace('{domain}', stdlibDomainLabel(entry.domain, copy))
      .replace('{category}', entry.category)
      .replace('{exports}', String((entry.exports || []).length))
      .replace('{params}', String((entry.params || []).length));
  }
  if (els.summaryEl) els.summaryEl.textContent = entry.logicalPath;
  if (els.srcPathEl) els.srcPathEl.textContent = entry.logicalPath;
  state.activeSourceText = String(entry.source || '').trim();
  renderSourceView(els, state, copy);
};

const renderAssetInspector = async (els, state, entry, ctx) => {
  state.activeEntry = entry;
  if (!els.dock || !entry) return;
  setStdlibChrome(els, false);
  const { announceEl } = els;
  const title = entry.name?.[ctx.lang] || entry.name?.en || entry.id;
  if (els.titleEl) els.titleEl.textContent = title;
  if (announceEl) announceEl.textContent = title;
  if (els.specsEl) els.specsEl.textContent = entry.specs?.[ctx.lang] || entry.specs?.en || '';
  if (els.summaryEl)
    els.summaryEl.textContent = entry.summary?.[ctx.lang] || entry.summary?.en || '';
  if (els.downloadEl) els.downloadEl.href = entry.outputHref;
  if (els.srcPathEl) els.srcPathEl.textContent = entry.sourcePath;
  if (els.srcLinkEl) els.srcLinkEl.href = entry.sourceHref;

  renderSpecsPanel(els, entry, ctx.copy, ctx.onFilterTag);
  renderUsePanel(els, entry, ctx.lang, ctx.copy);

  const token = ++state.fetchToken;
  if (state.sourceCache.has(entry.sourceHref)) {
    state.activeSourceText = state.sourceCache.get(entry.sourceHref);
    renderSourceView(els, state, ctx.copy);
    return;
  }
  state.activeSourceText = ctx.copy.loadingSource || 'Loading…';
  if (els.codeEl) els.codeEl.textContent = state.activeSourceText;
  try {
    const resp = await fetch(entry.sourceHref);
    const text = resp.ok ? (await resp.text()).trim() : entry.sourcePath;
    state.sourceCache.set(entry.sourceHref, text);
    if (token === state.fetchToken) {
      state.activeSourceText = text;
      renderSourceView(els, state, ctx.copy);
    }
  } catch {
    if (token === state.fetchToken) {
      state.activeSourceText = entry.sourcePath;
      renderSourceView(els, state, ctx.copy);
    }
  }
};

const bindInspectorEvents = (els, state, lang, copy, setTab) => {
  for (const btn of els.tabBtns) {
    btn.addEventListener('click', () => setTab(btn.dataset.inspectorTab));
  }
  els.rawToggleBtn?.addEventListener('click', () => {
    state.rawMode = !state.rawMode;
    renderSourceView(els, state, copy);
  });
  els.copyPromptBtn?.addEventListener('click', async () => {
    if (!state.activeEntry) return;
    try {
      await copyText(buildAgentPrompt(state.activeEntry, lang));
      flashButtonLabel(
        els.copyPromptBtn,
        copy.copied || 'Copied',
        copy.studioCopyPrompt || 'Copy Prompt',
      );
    } catch {}
  });
  els.copySourceBtn?.addEventListener('click', async () => {
    if (!state.activeSourceText) return;
    try {
      await copyText(state.activeSourceText);
      flashButtonLabel(els.copySourceBtn, copy.copied || 'Copied', copy.copy || 'Copy');
    } catch {}
  });
};

export const initInspector = (root, { lang, copy, onFilterTag }) => {
  const els = queryInspectorElements(root);
  const state = {
    sourceCache: new Map(),
    activeEntry: null,
    activeSourceText: '',
    rawMode: false,
    fetchToken: 0,
  };
  const setTab = (tabName) => {
    for (const btn of els.tabBtns) {
      btn.setAttribute('aria-selected', String(btn.dataset.inspectorTab === tabName));
    }
    for (const [key, panel] of Object.entries(els.panels)) {
      if (panel) panel.hidden = key !== tabName;
    }
  };

  bindInspectorEvents(els, state, lang, copy, setTab);
  setTab('source');

  return {
    render: (entry) => renderAssetInspector(els, state, entry, { lang, copy, onFilterTag }),
    renderStdlibSource: (entry) => renderStdlibInspector(els, state, entry, copy, setTab),
    setTab,
  };
};
