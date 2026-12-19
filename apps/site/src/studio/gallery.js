import { PAGE_SIZE, pageCount, pageWindow } from './pagination.js';

const pagerBtn = (label, page, { current, disabled, aria } = {}) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  btn.dataset.galleryPage = String(page);
  btn.disabled = Boolean(disabled);
  if (aria) btn.setAttribute('aria-label', aria);
  if (current) btn.setAttribute('aria-current', 'page');
  return btn;
};

export const initGallery = (root, { copy, onOpenAsset, onResetFilters, onPage }) => {
  const section = root.querySelector('[data-studio-gallery]');
  const cards = [...root.querySelectorAll('[data-gallery-card]')];
  const emptyEl = root.querySelector('[data-gallery-empty]');
  const pagerEl = root.querySelector('[data-gallery-pager]');

  for (const card of cards)
    card.addEventListener('click', () => onOpenAsset(card.dataset.galleryCard));
  root.querySelector('[data-gallery-reset]')?.addEventListener('click', onResetFilters);
  pagerEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-gallery-page]');
    if (!btn || btn.disabled || btn.hasAttribute('aria-current')) return;
    onPage(Number(btn.dataset.galleryPage));
    window.scrollTo({ top: 0 });
  });

  const update = (entries, page, isActiveMode) => {
    if (section) section.hidden = !isActiveMode;
    const total = entries.length;
    const pageIds = new Set(
      entries.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((e) => e.id),
    );
    for (const card of cards) {
      card.hidden = !pageIds.has(card.dataset.galleryCard);
      const img = isActiveMode && !card.hidden && card.querySelector('img[data-thumb-png]');
      if (img) {
        img.src = img.dataset.thumbPng;
        delete img.dataset.thumbPng;
        img.hidden = false;
      }
    }
    if (emptyEl) emptyEl.hidden = total > 0;
    if (pagerEl) {
      pagerEl.hidden = total === 0;
      const pages = pageCount(total);
      const range = document.createElement('span');
      range.className = 'pager-range';
      range.textContent = String(copy.studioPageRange || '{from}–{to} of {total}')
        .replaceAll('{from}', String(total ? (page - 1) * PAGE_SIZE + 1 : 0))
        .replaceAll('{to}', String(Math.min(total, page * PAGE_SIZE)))
        .replaceAll('{total}', String(total));
      const list = document.createElement('div');
      list.className = 'pager-pages';
      list.append(
        pagerBtn('‹', page - 1, { disabled: page <= 1, aria: copy.studioPrevPage || 'Previous' }),
        ...pageWindow(page, pages).map((n) => {
          if (n) return pagerBtn(String(n), n, { current: n === page });
          return Object.assign(document.createElement('span'), {
            className: 'pager-gap',
            textContent: '…',
          });
        }),
        pagerBtn('›', page + 1, { disabled: page >= pages, aria: copy.studioNextPage || 'Next' }),
      );
      pagerEl.replaceChildren(range, list);
    }
    if (isActiveMode && section) window.ashfoxViewer?.observeThumbnails?.(section);
  };

  return { update };
};
