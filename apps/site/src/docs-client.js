const initDocsSearch = () => {
  const q = (s) => document.querySelector(s);
  const shell = q('[data-docs-search-url]');
  const dialog = q('[data-docs-search-dialog]');
  const trigger = q('[data-docs-search-open]');
  const input = q('[data-docs-search-input]');
  const results = q('[data-docs-search-results]');
  if (!shell || !dialog || !trigger || !input || !results) return;

  const isKo = document.documentElement.lang === 'ko';
  const msg = {
    loading: isKo ? '검색 색인을 불러오는 중…' : 'Loading search index…',
    error: isKo ? '검색 색인을 불러올 수 없습니다.' : 'Could not load the search index.',
    retry: isKo ? '다시 시도' : 'Try again',
    empty: isKo ? '검색 결과가 없습니다.' : 'No results found.',
  };
  let index = null;
  let pending = null;
  const render = () => {
    if (index === null) return;
    const query = input.value.trim().toLowerCase();
    const matches = [];
    const examples = [];
    for (const item of index) {
      if (!query || item.hay.includes(query)) {
        matches.push(item);
        if (matches.length === 12) break;
      } else if (matches.length + examples.length < 12 && item.commands.includes(query)) {
        examples.push(item);
      }
    }
    const items =
      matches.length === 12 ? matches : matches.concat(examples.slice(0, 12 - matches.length));
    results.textContent = items.length ? '' : msg.empty;
    for (const item of items) {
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
  const openModal = (event) => {
    if (!dialog.open) {
      if (event.currentTarget === trigger || document.activeElement === document.body)
        trigger.focus();
      dialog.showModal();
    }
    input.focus();
    if (index !== null) return render();
    if (pending) return pending;
    results.textContent = msg.loading;
    pending = (async () => {
      const res = await fetch(shell.dataset.docsSearchUrl);
      if (!res.ok) throw new Error('Search index request failed');
      const data = await res.json();
      const valid =
        Array.isArray(data) &&
        data.every(
          (doc) =>
            doc &&
            typeof doc === 'object' &&
            ['title', 'section', 'description', 'route'].every((k) => typeof doc[k] === 'string') &&
            [doc.headings, doc.commands].every(
              (vals) => Array.isArray(vals) && vals.every((v) => typeof v === 'string'),
            ),
        );
      if (!valid) throw new Error('Invalid search index');
      return data.map(({ title, section, description, route, headings, commands }) => ({
        title,
        section,
        description,
        route,
        hay: `${title} ${section} ${description} ${headings.join(' ')}`.toLowerCase(),
        commands: commands.join('\n').toLowerCase(),
      }));
    })().then(
      (loaded) => {
        pending = null;
        index = loaded;
        render();
      },
      () => {
        pending = null;
        results.textContent = msg.error;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = msg.retry;
        retry.addEventListener('click', openModal);
        results.append(retry);
      },
    );
    return pending;
  };

  trigger.addEventListener('click', openModal);
  input.addEventListener('input', render);
  dialog.addEventListener('click', (e) => e.target === dialog && dialog.close());
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      void openModal(e);
    }
  });
};

initDocsSearch();

// Keep fitting tables out of the tab sequence as layout and font metrics change.
if (typeof ResizeObserver !== 'undefined') {
  const tableFrames = document.querySelectorAll('.doc-table-scroll');
  if (tableFrames.length) {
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
  }
}
