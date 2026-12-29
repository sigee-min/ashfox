import { catalogFilePath } from './artifactPaths.js';
import { createCameraPanel } from './camera.js';
import { formatByteSize } from '../../../../scripts/landing/build/specs.js';
import { assembleRegionalZip } from '../../../../packages/library/sdk/three/archive.ts';
import { galleryDomain } from '../../../../scripts/landing/domains.js';
import { genreLabel } from './app/header.js';
import { entryFacts, entryName } from './facts.js';
import { GUIDE_ROUTES } from './guides.js';
import { highlightAshfox } from './highlight.js';
import { buildAgentPrompt, buildUseSnippets } from './snippets.js';
import { copyAndFlash, is2dDomain, is3dDomain, resetCopyButton } from './state.js';

const mk = (tag, text, className) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};

const mediaRows = ({ domain, meta: m }, copy) => {
  if (is3dDomain(domain))
    return [
      [copy.specWorldSize, m.worldSize && `${m.worldSize} × ${m.worldSize} m`],
      [copy.specChunks, m.chunks],
      [copy.specTriangles, m.triangles?.toLocaleString('en')],
      [copy.specVertices, m.vertices?.toLocaleString('en')],
      [copy.specLods, m.lods?.join(', ')],
      [copy.specMotions, m.clips?.join(', ')],
    ];
  if (is2dDomain(domain)) {
    const ns = m.nineSlice;
    return [
      [copy.specResolution, `${m.width} × ${m.height} px`],
      [copy.specProfile, m.spriteProfile],
      [copy.specNineSlice, ns && `${ns.top} / ${ns.right} / ${ns.bottom} / ${ns.left} px`],
    ];
  }
  return [
    [copy.specDuration, copy.factSeconds.replace('{count}', m.durationSec.toFixed(2))],
    [copy.specSampleRate, `${m.sampleRate.toLocaleString('en')} Hz`],
    [copy.specChannels, m.channels],
    [copy.specLoop, m.loop ? copy.yes : copy.no],
  ];
};

const specRowsForEntry = (entry, copy) =>
  [
    [copy.specDomain, copy[galleryDomain(entry.domain).label]],
    [copy.studioGenreLabel, genreLabel(entry.genre, copy)],
    [copy.specCategory, entry.category],
    ...mediaRows(entry, copy),
    [copy.specSize, formatByteSize(entry.meta.byteLength)],
    [copy.specSourcePath, entry.sourcePath],
  ].filter(([, value]) => value);

const queryInspectorElements = (root) => {
  const q = (s) => root.querySelector(s);
  return {
    titleEl: q('[data-inspector-title]'),
    // The live region announces only the selected title, never the source or snippets.
    announceEl: q('[data-inspector-announce]'),
    specsEl: q('[data-inspector-specs]'),
    summaryEl: q('[data-inspector-summary]'),
    downloadEl: q('[data-inspector-download]'),
    guideEl: q('[data-inspector-guide]'),
    copyPromptBtn: q('[data-copy-asset-prompt]'),
    srcPathEl: q('[data-inspector-source-path]'),
    srcLinkEl: q('[data-inspector-source-link]'),
    cameraEdit: q('[data-camera-edit]'),
    camera: q('[data-camera-panel]'),
    codeEl: q('[data-inspector-code]'),
    copySourceBtn: q('[data-copy-asset-source]'),
    retrySourceBtn: q('[data-source-retry]'),
    specsTable: q('[data-specs-table]'),
    specsTags: q('[data-specs-tags]'),
    useList: q('[data-use-snippets]'),
    body: q('.panel-body'),
    tabBtns: [...root.querySelectorAll('[data-inspector-tab]')],
  };
};

const bindTabs = (tabs) => {
  const activate = (active) => {
    for (const tab of tabs) {
      const selected = tab === active;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
    }
    active.focus();
  };
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => activate(tab));
    tab.addEventListener('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const next = {
        ArrowRight: tabs[(index + 1) % tabs.length],
        ArrowLeft: tabs.at(index - 1),
        Home: tabs[0],
        End: tabs.at(-1),
      }[event.key];
      if (!next) return;
      event.preventDefault();
      activate(next);
    });
  }
};

/** One real link for every kind. A world is many files, so a click packs them into one ZIP here. */
const createDownload = (link, copy) => {
  let entry = null;
  let abort = null;
  const label = () =>
    copy.studioDownload.replace(
      '{format}',
      entry.domain === 'world' ? 'ZIP' : galleryDomain(entry.domain).format.toUpperCase(),
    );
  const packWorld = async () => {
    const controller = (abort = new AbortController());
    link.setAttribute('aria-busy', 'true');
    let failure;
    try {
      // The entries lie where the snippets look for them: under the path of the live preview.
      const blob = await assembleRegionalZip(entry.outputHref, {
        prefix: catalogFilePath(entry).replace(/\/current\.json$/u, ''),
        signal: controller.signal,
        onProgress: (ratio) => {
          if (abort === controller) link.textContent = `${label()} ${Math.round(ratio * 100)}%`;
        },
      });
      if (abort !== controller) return;
      const anchor = document.createElement('a');
      const href = URL.createObjectURL(blob);
      anchor.href = href;
      anchor.download = `${entry.id.replaceAll('_', '-')}.zip`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    } catch (error) {
      failure = error instanceof RangeError ? `${error.message} · ${copy.retry}` : copy.retry;
    }
    if (abort !== controller) return;
    abort = null;
    link.removeAttribute('aria-busy');
    link.textContent = failure ?? label();
  };
  link.addEventListener('click', (event) => {
    if (entry.domain !== 'world') return;
    event.preventDefault();
    if (!abort) void packWorld();
  });
  return (next) => {
    abort?.abort();
    abort = null;
    entry = next;
    link.removeAttribute('aria-busy');
    link.textContent = label();
    link.href = entry.downloadHref ?? entry.outputHref;
    link.toggleAttribute('download', entry.domain !== 'world');
  };
};

export const initInspector = (root, { lang, copy, onFilterTag }) => {
  const els = queryInspectorElements(root);
  const sourceCache = new Map();
  const mountCameraPanel = createCameraPanel(els.camera, {
    Preview: copy.cameraPreview,
    'Camera design': copy.cameraDesign,
    preset: copy.cameraPreset,
    focus: copy.cameraFocus,
    quality: copy.cameraQuality,
    look: copy.cameraLook,
  });
  const setDownload = createDownload(els.downloadEl, copy);
  let activeEntry = null;
  let source = { status: 'loading' };

  const renderSourceView = () => {
    const ready = source.status === 'ready';
    els.copySourceBtn.disabled = !ready;
    if (!ready) resetCopyButton(els.copySourceBtn, copy.copySource);
    els.retrySourceBtn.hidden = source.status !== 'error';
    if (ready) els.codeEl.innerHTML = highlightAshfox(source.text);
    else
      els.codeEl.textContent = source.status === 'error' ? copy.sourceFailed : copy.loadingSource;
  };

  const showSource = (entry, text) => {
    sourceCache.set(entry.sourceHref, text);
    source = { status: 'ready', text };
    renderSourceView();
  };
  const showCameraPanel = (entry) => {
    if (entry.domain !== 'world') return;
    mountCameraPanel(source.text, (text) => activeEntry === entry && showSource(entry, text));
    els.cameraEdit.hidden = false;
  };

  // Only the current request may publish its result or populate the success-only cache.
  const loadSource = async (entry) => {
    const request = { status: 'loading' };
    source = request;
    let text = sourceCache.get(entry.sourceHref);
    if (text === undefined) {
      renderSourceView();
      try {
        const resp = await fetch(entry.sourceHref);
        if (resp.ok) text = await resp.text();
      } catch {
        // An unreachable source is shown as an error with a retry below.
      }
      if (source !== request) return;
    }
    if (text === undefined) {
      source = { status: 'error' };
      renderSourceView();
      return;
    }
    showSource(entry, text);
    showCameraPanel(entry);
  };

  bindTabs(els.tabBtns);
  els.copyPromptBtn.addEventListener('click', () =>
    copyAndFlash(
      els.copyPromptBtn,
      buildAgentPrompt(activeEntry, copy, location.origin),
      copy,
      copy.studioCopyPrompt,
    ),
  );
  els.copySourceBtn.addEventListener('click', () =>
    copyAndFlash(els.copySourceBtn, source.text, copy, copy.copySource),
  );
  els.retrySourceBtn.addEventListener('click', () => loadSource(activeEntry));

  const renderTag = (tag) => {
    const btn = mk('button', `#${tag}`, 'tool');
    btn.type = 'button';
    btn.addEventListener('click', () => onFilterTag(tag));
    return btn;
  };
  const renderSnippet = (snippet) => {
    const card = mk('section', undefined, 'use-card');
    const head = mk('div', undefined, 'use-card-head');
    const btn = mk('button', copy.copy, 'tool');
    btn.type = 'button';
    btn.setAttribute('aria-label', `${copy.copy}: ${snippet.label}`);
    btn.addEventListener('click', () => copyAndFlash(btn, snippet.code, copy, copy.copy));
    head.append(mk('h3', snippet.label), btn);
    const pre = mk('pre');
    pre.tabIndex = 0;
    pre.append(mk('code', snippet.code));
    card.append(head, pre);
    return card;
  };

  return {
    announce: () => (els.announceEl.textContent = els.titleEl.textContent),
    render: (entry) => {
      activeEntry = entry;
      els.cameraEdit.hidden = true;
      resetCopyButton(els.copyPromptBtn, copy.studioCopyPrompt);
      resetCopyButton(els.copySourceBtn, copy.copySource);
      els.titleEl.textContent = entryName(entry, lang);
      els.specsEl.textContent = entryFacts(entry, copy).join(' · ');
      els.summaryEl.textContent = entry.summary?.[lang] || '';
      setDownload(entry);
      els.guideEl.href = `${root.dataset.prefix}/docs/${GUIDE_ROUTES[entry.domain]}/`;
      els.guideEl.textContent = copy.studioGuide.replace(
        '{kind}',
        copy[galleryDomain(entry.domain).label],
      );
      els.srcPathEl.textContent = entry.sourcePath;
      els.srcLinkEl.href = entry.sourceHref;
      els.specsTable.replaceChildren(
        ...specRowsForEntry(entry, copy).flatMap(([label, value]) => [
          mk('dt', label),
          mk('dd', value),
        ]),
      );
      els.specsTags.replaceChildren(...[...new Set(entry.tags)].map(renderTag));
      els.useList.replaceChildren(
        ...buildUseSnippets(entry, copy, location.origin).map(renderSnippet),
      );
      els.body.scrollTop = 0;
      void loadSource(entry);
    },
  };
};
