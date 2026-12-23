import { collectGenres } from '../state.js';

const GENRE_LABELS = {
  fantasy: 'genreFantasy',
  dungeon: 'genreDungeon',
  modern: 'genreModern',
  nature: 'genreNature',
  ui: 'genreUi',
};
export const genreLabel = (genre, copy) => copy[GENRE_LABELS[genre]] || genre;

export const queryStudioElements = (root) => ({
  root,
  countBadge: root.querySelector('[data-catalog-count]'),
  searchInput: root.querySelector('[data-studio-search]'),
  domainBtns: [...root.querySelectorAll('[data-domain-tab]')],
  genreWrap: root.querySelector('[data-genre-wrap]'),
  genreSelect: root.querySelector('[data-genre-select]'),
});

/** The genre picker lists only the genres present in the current domain. */
export const renderGenreSelect = ({ els, state, copy, catalog }) => {
  const select = els.genreSelect;
  const genres = collectGenres(catalog, state.domain);
  els.genreWrap.hidden = genres.length <= 1;
  const signature = genres.join();
  if (select.dataset.options !== signature) {
    select.replaceChildren(
      new Option(copy.genreAll, 'all'),
      ...genres.map((genre) => new Option(genreLabel(genre, copy), genre)),
    );
    select.dataset.options = signature;
  }
  select.value = state.genre;
};

export const syncHeaderControls = ({ els, state, copy }, visibleCount) => {
  els.root.dataset.studioMode = state.mode;
  for (const btn of els.domainBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.domainTab === state.domain));
  }
  if (els.searchInput.value !== state.query) els.searchInput.value = state.query;
  // The count is a live region: write it only when it changes.
  const count = `${visibleCount} ${copy.studioCountLabel}`;
  if (els.countBadge.textContent !== count) els.countBadge.textContent = count;
};
