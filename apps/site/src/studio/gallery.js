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

const isPlainClick = (e) => !(e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);

export const initGallery = (root, { copy, onOpenAsset, onResetFilters, onPage }) => {
  const cards = new Map(
    [...root.querySelectorAll('[data-gallery-card]')].map((card) => [
      card.dataset.galleryCard,
      card,
    ]),
  );
  const listEl = root.querySelector('[data-studio-gallery-grid]');
  const emptyEl = root.querySelector('[data-gallery-empty]');
  const pagerEl = root.querySelector('[data-gallery-pager]');

  // Each row is a real link, so a new tab or a shared address works; a plain click stays here.
  listEl.addEventListener('click', (e) => {
    const card = e.target.closest('[data-gallery-card]');
    if (!card || !isPlainClick(e)) return;
    e.preventDefault();
    onOpenAsset(card.dataset.galleryCard);
  });
  root.querySelector('[data-gallery-reset]').addEventListener('click', onResetFilters);
  pagerEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-gallery-page]');
    if (!btn || btn.hasAttribute('aria-current')) return;
    onPage(Number(btn.dataset.galleryPage));
    listEl.scrollTop = 0;
    pagerEl.querySelector('[aria-current]').focus({ preventScroll: true });
    listEl.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  });

  const renderPager = (total, page) => {
    const pages = pageCount(total);
    pagerEl.hidden = pages < 2;
    const range = document.createElement('span');
    range.className = 'pager-range';
    range.textContent = copy.studioPageRange
      .replace('{from}', String((page - 1) * PAGE_SIZE + 1))
      .replace('{to}', String(Math.min(total, page * PAGE_SIZE)))
      .replace('{total}', String(total));
    const list = document.createElement('div');
    list.className = 'pager-pages';
    list.append(
      pagerBtn('‹', page - 1, {
        disabled: page <= 1,
        aria: copy.studioPrevPage,
      }),
      ...pageWindow(page, pages).map((n) =>
        n
          ? pagerBtn(String(n), n, { current: n === page })
          : Object.assign(document.createElement('span'), {
              className: 'pager-gap',
              textContent: '…',
            }),
      ),
      pagerBtn('›', page + 1, {
        disabled: page >= pages,
        aria: copy.studioNextPage,
      }),
    );
    pagerEl.replaceChildren(range, list);
  };

  return {
    /** Shows one page of the results and marks the asset on the stage. */
    update: (entries, page, currentId) => {
      const pageIds = new Set(
        entries.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((e) => e.id),
      );
      for (const [id, card] of cards) {
        card.hidden = card.parentElement.hidden = !pageIds.has(id);
        if (id === currentId) card.setAttribute('aria-current', 'true');
        else card.removeAttribute('aria-current');
      }
      emptyEl.hidden = entries.length > 0;
      renderPager(entries.length, page);
    },
    reveal: (id) => cards.get(id)?.scrollIntoView({ block: 'nearest', behavior: 'instant' }),
    /** Returns the keyboard to a row, or to the search field when the filters hide that row. */
    focus: (id) => {
      const card = cards.get(id);
      const target = card && !card.hidden ? card : root.querySelector('[data-studio-search]');
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    },
    hasFocus: () => listEl.contains(document.activeElement),
  };
};
