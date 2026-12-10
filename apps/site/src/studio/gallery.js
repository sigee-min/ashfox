export const PAGE_SIZE = 12;

export const pageCount = (total) => Math.max(1, Math.ceil(total / PAGE_SIZE));

/** Page numbers to show: always the first and last, the current one and its neighbours. */
export const pageWindow = (page, pages) => {
  const keep = new Set([1, pages, page - 1, page, page + 1]);
  const out = [];
  for (let n = 1; n <= pages; n += 1) {
    if (!keep.has(n)) continue;
    if (out.length && n - out[out.length - 1] > 1) out.push(0);
    out.push(n);
  }
  return out;
};

const fill = (template, values) =>
  Object.entries(values).reduce(
    (text, [key, value]) => text.replaceAll(`{${key}}`, String(value)),
    String(template),
  );

const pagerButton = (label, page, { current = false, disabled = false, aria } = {}) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  btn.dataset.galleryPage = String(page);
  btn.disabled = disabled;
  if (aria) btn.setAttribute('aria-label', aria);
  if (current) btn.setAttribute('aria-current', 'page');
  return btn;
};

const renderPager = (pagerEl, { page, pages, total }, copy) => {
  if (!pagerEl) return;
  pagerEl.hidden = total === 0;
  const from = total ? (page - 1) * PAGE_SIZE + 1 : 0;
  const to = Math.min(total, page * PAGE_SIZE);
  const range = document.createElement('span');
  range.className = 'pager-range';
  range.textContent = fill(copy.studioPageRange || '{from}–{to} of {total}', { from, to, total });
  const list = document.createElement('div');
  list.className = 'pager-pages';
  list.append(
    pagerButton('‹', page - 1, { disabled: page <= 1, aria: copy.studioPrevPage || 'Previous' }),
  );
  for (const n of pageWindow(page, pages)) {
    if (n === 0) {
      const gap = document.createElement('span');
      gap.className = 'pager-gap';
      gap.textContent = '…';
      list.append(gap);
    } else list.append(pagerButton(String(n), n, { current: n === page }));
  }
  list.append(
    pagerButton('›', page + 1, { disabled: page >= pages, aria: copy.studioNextPage || 'Next' }),
  );
  pagerEl.replaceChildren(range, list);
};

const activateThumbnail = (card) => {
  const img = card.querySelector('img[data-thumb-png]');
  if (!img) return;
  img.src = img.dataset.thumbPng;
  delete img.dataset.thumbPng;
  img.hidden = false;
};

export const initGallery = (root, { copy, onOpenAsset, onResetFilters, onPage }) => {
  const section = root.querySelector('[data-studio-gallery]');
  const cards = [...root.querySelectorAll('[data-gallery-card]')];
  const emptyEl = root.querySelector('[data-gallery-empty]');
  const resetBtn = root.querySelector('[data-gallery-reset]');
  const pagerEl = root.querySelector('[data-gallery-pager]');

  for (const card of cards) {
    card.addEventListener('click', () => onOpenAsset(card.dataset.galleryCard));
  }
  resetBtn?.addEventListener('click', onResetFilters);
  pagerEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-gallery-page]');
    if (!btn || btn.disabled || btn.hasAttribute('aria-current')) return;
    onPage(Number(btn.dataset.galleryPage));
    window.scrollTo({ top: 0 });
  });

  /** Shows one page of the filtered entries (already in catalog order). */
  const update = (entries, page, isActiveMode) => {
    if (section) section.hidden = !isActiveMode;
    const pageIds = new Set(
      entries.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((entry) => entry.id),
    );
    for (const card of cards) {
      card.hidden = !pageIds.has(card.dataset.galleryCard);
      if (isActiveMode && !card.hidden) activateThumbnail(card);
    }
    if (emptyEl) emptyEl.hidden = entries.length > 0;
    renderPager(pagerEl, { page, pages: pageCount(entries.length), total: entries.length }, copy);
    if (isActiveMode && section) {
      window.ashfoxViewer?.observeThumbnails?.(section);
    }
  };

  return { update };
};
