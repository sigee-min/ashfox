import { copyText, flashButtonLabel } from './state.js';
import { formatStdlibCount, stdlibDomainLabel } from './stdlibState.js';

const clearWithMuted = (container, text) => {
  container.innerHTML = '';
  const p = document.createElement('p');
  p.className = 'stdlib-muted';
  p.textContent = text;
  container.append(p);
};

const renderExportsSection = (el, exportsList, copy) => {
  if (!el) return;
  if (!exportsList.length) {
    clearWithMuted(el, copy.stdlibNoExports || 'No exported symbols.');
    return;
  }
  el.innerHTML = '';
  for (const exp of exportsList) {
    const card = document.createElement('div');
    card.className = 'stdlib-export-item';
    const kind = document.createElement('span');
    kind.className = 'stdlib-export-kind';
    kind.textContent = exp.kind;
    const name = document.createElement('code');
    name.className = 'stdlib-export-name';
    name.textContent = exp.name;
    card.append(kind, name);
    if (exp.target) {
      const target = document.createElement('span');
      target.className = 'stdlib-export-target';
      target.textContent = `→ ${exp.target}`;
      card.append(target);
    }
    el.append(card);
  }
};

const dedupeParams = (paramsList) => {
  const seen = new Set();
  const unique = [];
  for (const param of paramsList) {
    const type = param.type || '—';
    const defaultValue = param.defaultValue || '—';
    const key = `${param.name}\u0000${type}\u0000${defaultValue}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ name: param.name, type, defaultValue });
  }
  return unique;
};

const renderParamsSection = (el, paramsList, copy) => {
  if (!el) return;
  const uniqueParams = dedupeParams(paramsList);
  if (!uniqueParams.length) {
    el.classList.add('is-empty');
    clearWithMuted(el, copy.stdlibNoParams || 'No configurable parameters.');
    return;
  }
  el.classList.remove('is-empty');
  el.innerHTML = '';
  const table = document.createElement('table');
  table.className = 'stdlib-params-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const heading of [
    copy.stdlibParamName || 'Name',
    copy.stdlibParamType || 'Type',
    copy.stdlibParamDefault || 'Default',
  ]) {
    const th = document.createElement('th');
    th.textContent = heading;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = document.createElement('tbody');
  for (const param of uniqueParams) {
    const tr = document.createElement('tr');
    for (const value of [param.name, param.type, param.defaultValue]) {
      const td = document.createElement('td');
      const code = document.createElement('code');
      code.textContent = value;
      td.append(code);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  el.append(table);
};

const renderImportsSection = (el, importsList, copy, onJumpStd) => {
  if (!el) return;
  if (!importsList.length) {
    clearWithMuted(el, copy.stdlibNoImports || 'No std/ imports.');
    return;
  }
  el.innerHTML = '';
  for (const spec of importsList) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stdlib-nav-pill';
    btn.dataset.stdlibJumpImport = spec;
    const code = document.createElement('code');
    code.textContent = spec;
    btn.append(code);
    btn.addEventListener('click', () => onJumpStd(spec));
    el.append(btn);
  }
};

const renderUsedBySection = (el, usedByIds, catalogIndex, lang, copy, onJumpAsset) => {
  if (!el) return;
  if (!usedByIds.length) {
    clearWithMuted(el, copy.stdlibNoUsedBy || 'Not imported by any showcase asset.');
    return;
  }
  el.innerHTML = '';
  for (const assetId of usedByIds) {
    const entry = catalogIndex.get(assetId)?.entry;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stdlib-nav-pill';
    btn.dataset.stdlibUsedAsset = assetId;
    if (entry?.thumbHref) {
      const img = document.createElement('img');
      img.className = 'stdlib-pill-thumb';
      img.src = entry.thumbHref;
      img.alt = '';
      btn.append(img);
    }
    const label = document.createElement('span');
    label.textContent = entry?.name?.[lang] || entry?.name?.en || assetId;
    btn.append(label);
    if (entry?.domain) {
      const domain = document.createElement('span');
      domain.className = 'stdlib-pill-domain';
      domain.textContent = entry.domain;
      btn.append(domain);
    }
    btn.addEventListener('click', () => onJumpAsset(assetId));
    el.append(btn);
  }
};

const queryStdlibElements = (root) => ({
  stageEl: root.querySelector('[data-stage-stdlib]'),
  listEl: root.querySelector('[data-stdlib-list]'),
  domainBadge: root.querySelector('[data-stdlib-domain-badge]'),
  catBadge: root.querySelector('[data-stdlib-cat-badge]'),
  specEl: root.querySelector('[data-stdlib-specifier]'),
  pathEl: root.querySelector('[data-stdlib-path]'),
  importCodeEl: root.querySelector('[data-stdlib-import-code]'),
  cliCodeEl: root.querySelector('[data-stdlib-cli-code]'),
  copyImportBtn: root.querySelector('[data-stdlib-copy-import]'),
  copyCliBtn: root.querySelector('[data-stdlib-copy-cli]'),
  exportsEl: root.querySelector('[data-stdlib-exports]'),
  paramsEl: root.querySelector('[data-stdlib-params]'),
  importsEl: root.querySelector('[data-stdlib-imports]'),
  usedByEl: root.querySelector('[data-stdlib-usedby]'),
});

const createStdlibRailRow = (entry, copy, onSelectStd) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'studio-row stdlib-row';
  btn.setAttribute('role', 'option');
  btn.dataset.stdlibRow = entry.specifier;
  btn.dataset.domain = entry.domain;
  btn.setAttribute('aria-selected', 'false');

  const meta = document.createElement('span');
  meta.className = 'studio-row-meta';
  const strong = document.createElement('strong');
  strong.textContent = entry.id;
  const sub = document.createElement('span');
  sub.textContent = formatStdlibCount(
    copy.stdlibExportCount || '{count} exports',
    (entry.exports || []).length,
  );
  meta.append(strong, sub);
  btn.append(meta);
  btn.addEventListener('click', () => onSelectStd(entry.specifier));
  return btn;
};

const syncSelectedStdlibRow = (railRows, listEl, specifier) => {
  for (const row of railRows) {
    const selected = row.dataset.stdlibRow === specifier;
    row.setAttribute('aria-selected', String(selected));
    if (!selected || row.hidden || !listEl) continue;
    const rowTop = row.offsetTop - listEl.offsetTop;
    const rowBottom = rowTop + row.offsetHeight;
    if (rowTop < listEl.scrollTop) {
      listEl.scrollTop = Math.max(0, rowTop - 6);
    } else if (rowBottom > listEl.scrollTop + listEl.clientHeight) {
      listEl.scrollTop = rowBottom - listEl.clientHeight + 6;
    }
  }
};

const bindCopyButton = (btn, getSnippet, copy) => {
  btn?.addEventListener('click', async () => {
    const snippet = getSnippet();
    if (!snippet) return;
    try {
      await copyText(snippet);
      flashButtonLabel(btn, copy.copied || 'Copied', copy.copy || 'Copy');
    } catch {}
  });
};

const showStdlibEntry = (els, state, entry, ctx) => {
  if (!els.stageEl || !entry) return;
  els.stageEl.hidden = false;
  syncSelectedStdlibRow(state.railRows, els.listEl, entry.specifier);

  if (els.domainBadge) els.domainBadge.textContent = stdlibDomainLabel(entry.domain, ctx.copy);
  if (els.catBadge) els.catBadge.textContent = entry.category;
  if (els.specEl) els.specEl.textContent = entry.specifier;
  if (els.pathEl) els.pathEl.textContent = entry.logicalPath;

  state.activeImportSnippet = `import "${entry.specifier}" as ${entry.module};`;
  state.activeCliSnippet = `ashfox library std show ${entry.id}`;
  if (els.importCodeEl) els.importCodeEl.textContent = state.activeImportSnippet;
  if (els.cliCodeEl) els.cliCodeEl.textContent = state.activeCliSnippet;

  renderExportsSection(els.exportsEl, entry.exports || [], ctx.copy);
  renderParamsSection(els.paramsEl, entry.params || [], ctx.copy);
  renderImportsSection(els.importsEl, entry.imports || [], ctx.copy, ctx.onSelectStd);
  renderUsedBySection(
    els.usedByEl,
    entry.usedBy || [],
    ctx.catalogIndex,
    ctx.lang,
    ctx.copy,
    ctx.onJumpAsset,
  );
};

export const initStdlibStage = (root, { lang, copy, catalogIndex, onSelectStd, onJumpAsset }) => {
  const els = queryStdlibElements(root);
  const state = {
    railRows: [],
    populated: false,
    activeImportSnippet: '',
    activeCliSnippet: '',
  };
  const ctx = { lang, copy, catalogIndex, onSelectStd, onJumpAsset };

  const populateRail = (entries) => {
    if (!els.listEl || state.populated) return;
    state.populated = true;
    const frag = document.createDocumentFragment();
    state.railRows = entries.map((entry) => {
      const row = createStdlibRailRow(entry, copy, onSelectStd);
      frag.append(row);
      return row;
    });
    els.listEl.append(frag);
  };

  const updateRail = (visibleSpecifiers, isStdlibWorkbench) => {
    if (!els.listEl) return 0;
    els.listEl.hidden = !isStdlibWorkbench;
    if (!isStdlibWorkbench) return 0;
    let visibleCount = 0;
    for (const row of state.railRows) {
      const show = visibleSpecifiers.has(row.dataset.stdlibRow);
      row.hidden = !show;
      if (show) visibleCount += 1;
    }
    return visibleCount;
  };

  bindCopyButton(els.copyImportBtn, () => state.activeImportSnippet, copy);
  bindCopyButton(els.copyCliBtn, () => state.activeCliSnippet, copy);

  return {
    populateRail,
    updateRail,
    show: (entry) => showStdlibEntry(els, state, entry, ctx),
    hide: () => {
      if (els.stageEl) els.stageEl.hidden = true;
    },
  };
};
