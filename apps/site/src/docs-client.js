const searchMessages = {
  en: {
    loading: 'Loading search index…',
    error: 'Could not load the search index.',
    retry: 'Try again',
    empty: 'No results found.',
  },
  ko: {
    loading: '검색 색인을 불러오는 중…',
    error: '검색 색인을 불러올 수 없습니다.',
    retry: '다시 시도',
    empty: '검색 결과가 없습니다.',
  },
};

const isSearchDoc = (doc) =>
  doc !== null &&
  typeof doc === 'object' &&
  ['title', 'section', 'description', 'route'].every((key) => typeof doc[key] === 'string') &&
  [doc.headings, doc.commands].every(
    (values) => Array.isArray(values) && values.every((value) => typeof value === 'string'),
  );

const fetchSearchIndex = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error('Search index request failed');
  const index = await response.json();
  if (!Array.isArray(index) || !index.every(isSearchDoc)) throw new Error('Invalid search index');
  return index.map(({ title, section, description, route, headings, commands }) => ({
    title,
    section,
    description,
    route,
    hay: `${title} ${section} ${description} ${headings.join(' ')}`.toLowerCase(),
    commands: commands.join('\n').toLowerCase(),
  }));
};

const matchSearchDocs = (index, query) => {
  const q = query.trim().toLowerCase();
  const limit = 12;
  const matches = [];
  const examples = [];
  for (const item of index) {
    if (!q || item.hay.includes(q)) {
      matches.push(item);
      if (matches.length === limit) return matches;
    } else if (matches.length + examples.length < limit && item.commands.includes(q)) {
      examples.push(item);
    }
  }
  return matches.concat(examples.slice(0, limit - matches.length));
};

const renderSearchResults = (results, index, query, messages) => {
  const matches = matchSearchDocs(index, query);
  results.textContent = matches.length ? '' : messages.empty;
  for (const item of matches) {
    const a = document.createElement('a');
    a.href = item.route;
    const strong = document.createElement('strong');
    strong.textContent = item.title;
    const span = document.createElement('span');
    span.textContent = `${item.section} · ${item.description}`;
    a.append(strong, span);
    results.append(a);
  }
};

const initDocsSearch = () => {
  const shell = document.querySelector('[data-docs-search-url]');
  const dialog = document.querySelector('[data-docs-search-dialog]');
  const trigger = document.querySelector('[data-docs-search-open]');
  const input = document.querySelector('[data-docs-search-input]');
  const results = document.querySelector('[data-docs-search-results]');
  if (!shell || !dialog || !trigger || !input || !results) return;

  const messages = searchMessages[document.documentElement.lang] ?? searchMessages.en;
  let index = null;
  let pending = null;
  const render = () => {
    if (index !== null) renderSearchResults(results, index, input.value, messages);
  };
  const loadIndex = () => {
    if (index !== null) return render();
    if (pending) return pending;
    results.textContent = messages.loading;
    pending = fetchSearchIndex(shell.dataset.docsSearchUrl).then(
      (loaded) => {
        pending = null;
        index = loaded;
        render();
      },
      () => {
        pending = null;
        results.textContent = messages.error;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = messages.retry;
        retry.addEventListener('click', openModal);
        results.append(retry);
      },
    );
    return pending;
  };

  const openModal = (event) => {
    if (!dialog.open) {
      if (event.currentTarget === trigger || document.activeElement === document.body)
        trigger.focus();
      dialog.showModal();
    }
    input.focus();
    return loadIndex();
  };

  trigger.addEventListener('click', openModal);
  input.addEventListener('input', render);
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      void openModal(event);
    }
  });
};

initDocsSearch();

// Keep fitting tables out of the tab sequence as layout and font metrics change.
const initTableScroll = () => {
  if (typeof ResizeObserver === 'undefined') return;
  const tableFrames = document.querySelectorAll('.doc-table-scroll');
  if (!tableFrames.length) return;
  const observer = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const frame = target.closest('.doc-table-scroll');
      frame.tabIndex = frame.scrollWidth > frame.clientWidth ? 0 : -1;
    }
  });
  for (const frame of tableFrames) {
    observer.observe(frame);
    observer.observe(frame.firstElementChild);
  }
};

initTableScroll();
