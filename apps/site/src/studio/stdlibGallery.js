import { formatStdlibCount, stdlibDomainLabel } from './stdlibState.js';

const formatUsedLabel = (count, copy) => {
  if (count === 0) return copy.stdlibUsedInZero || 'Not used in showcase';
  if (count === 1) return copy.stdlibUsedInOne || 'Used in 1 showcase asset';
  return formatStdlibCount(copy.stdlibUsedInCount || 'Used in {count} showcase assets', count);
};

const createCardElement = (entry, copy, onOpenStd) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'stdlib-card';
  btn.dataset.stdlibCard = entry.specifier;
  btn.dataset.domain = entry.domain;
  btn.dataset.category = entry.category;

  const top = document.createElement('div');
  top.className = 'stdlib-card-top';
  const domainBadge = document.createElement('span');
  domainBadge.className = 'stdlib-domain-badge';
  domainBadge.textContent = stdlibDomainLabel(entry.domain, copy);
  const catBadge = document.createElement('span');
  catBadge.className = 'stdlib-cat-badge';
  catBadge.textContent = entry.category;
  top.append(domainBadge, catBadge);

  const spec = document.createElement('h3');
  spec.className = 'stdlib-card-spec';
  spec.textContent = entry.specifier;

  const chips = document.createElement('div');
  chips.className = 'stdlib-card-chips';
  const exportsList = entry.exports || [];
  for (const exp of exportsList.slice(0, 3)) {
    const chip = document.createElement('span');
    chip.className = 'stdlib-mini-chip';
    chip.textContent = exp.name;
    chips.append(chip);
  }
  if (exportsList.length > 3) {
    const more = document.createElement('span');
    more.className = 'stdlib-mini-chip';
    more.textContent = `+${exportsList.length - 3}`;
    chips.append(more);
  }

  const foot = document.createElement('div');
  foot.className = 'stdlib-card-foot';
  const counts = document.createElement('span');
  const exportLabel = formatStdlibCount(
    copy.stdlibExportCount || '{count} exports',
    exportsList.length,
  );
  const paramLabel = formatStdlibCount(
    copy.stdlibParamCount || '{count} params',
    (entry.params || []).length,
  );
  counts.textContent = `${exportLabel} · ${paramLabel}`;

  const usedCount = (entry.usedBy || []).length;
  const used = document.createElement('span');
  used.className = `stdlib-used-indicator${usedCount > 0 ? ' is-used' : ''}`;
  used.textContent = formatUsedLabel(usedCount, copy);
  foot.append(counts, used);

  btn.append(top, spec, chips, foot);
  btn.addEventListener('click', () => onOpenStd(entry.specifier));
  return btn;
};

export const initStdlibGallery = (root, { copy, onOpenStd }) => {
  const grid = root.querySelector('[data-stdlib-gallery-grid]');
  let cards = [];
  let populated = false;

  const populate = (entries) => {
    if (!grid || populated) return;
    populated = true;
    const frag = document.createDocumentFragment();
    cards = entries.map((entry) => {
      const card = createCardElement(entry, copy, onOpenStd);
      frag.append(card);
      return card;
    });
    grid.append(frag);
  };

  const update = (visibleSpecifiers, isActive) => {
    if (!grid) return 0;
    grid.hidden = !isActive;
    if (!isActive) return 0;
    let count = 0;
    for (const card of cards) {
      const show = visibleSpecifiers.has(card.dataset.stdlibCard);
      card.hidden = !show;
      if (show) count += 1;
    }
    return count;
  };

  return { populate, update };
};
