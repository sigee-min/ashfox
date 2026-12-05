import { collectGenres } from '../state.js';

const GENRE_LABELS = {
  fantasy: 'genreFantasy',
  scifi: 'genreScifi',
  dungeon: 'genreDungeon',
  horror: 'genreHorror',
  modern: 'genreModern',
  postapoc: 'genrePostapoc',
  nature: 'genreNature',
  ui: 'genreUi',
};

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
  if (!select) return;
  const genres = collectGenres(catalog, state.domain);
  if (els.genreWrap) els.genreWrap.hidden = genres.length <= 1;
  const options = [['all', copy.genreAll || 'All genres']].concat(
    genres.map((genre) => [genre, copy[GENRE_LABELS[genre]] || genre]),
  );
  const signature = options.map(([value]) => value).join();
  if (select.dataset.options !== signature) {
    select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    select.dataset.options = signature;
  }
  select.value = state.genre;
  select.classList.toggle('is-set', state.genre !== 'all');
};

export const syncHeaderControls = ({ els, state, copy }, visibleCount) => {
  els.root.dataset.studioMode = state.mode;
  for (const btn of els.domainBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.domainTab === state.domain));
  }
  if (els.searchInput && els.searchInput.value !== state.query) {
    els.searchInput.value = state.query;
  }
  if (els.countBadge) {
    els.countBadge.textContent = `${visibleCount} ${copy.studioCountLabel || 'assets'}`;
  }
};
