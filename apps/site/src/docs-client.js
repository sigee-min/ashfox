const initDocsSearch = () => {
  const q = (s) => document.querySelector(s);
  const shell = q('[data-docs-search-url]');
  const dialog = q('[data-docs-search-dialog]');
  const trigger = q('[data-docs-search-open]');
  const input = q('[data-docs-search-input]');
  const results = q('[data-docs-search-results]');
  if (!shell || !dialog || !trigger || !input || !results) return;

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
    results.textContent = items.length ? '' : siteCopy.docsSearchEmpty;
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
    results.textContent = siteCopy.docsSearchLoading;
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
        results.textContent = siteCopy.docsSearchError;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = siteCopy.retry;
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

const docHeadings = [...document.querySelectorAll('.doc-article :is(h2, h3, h4)[id]')];
const isBefore = (node, other) =>
  Boolean(node.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING);

// Keep fitting tables out of the tab sequence as layout and font metrics change. A table that
// scrolls is a named region, called after the section it stands in.
const tableFrames = document.querySelectorAll('.doc-table-scroll');
const tableObserver = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const frame = target.closest('.doc-table-scroll');
    const scrolls = frame.scrollWidth > frame.clientWidth;
    frame.tabIndex = scrolls ? 0 : -1;
    const heading = scrolls && docHeadings.findLast((item) => isBefore(item, frame));
    if (heading) {
      frame.setAttribute('role', 'region');
      frame.setAttribute('aria-labelledby', heading.id);
    } else {
      frame.removeAttribute('role');
      frame.removeAttribute('aria-labelledby');
    }
  }
});
for (const frame of tableFrames) {
  tableObserver.observe(frame);
  tableObserver.observe(frame.firstElementChild);
}

/** Scrolls a side list, never the page, so that its current link is in sight. */
const revealInList = (list, link) => {
  if (!link || list.scrollHeight <= list.clientHeight) return;
  const top = link.getBoundingClientRect().top - list.getBoundingClientRect().top;
  if (top < 48 || top > list.clientHeight - 48) list.scrollTop += top - list.clientHeight / 2;
};

const tocs = [...document.querySelectorAll('[data-toc]')];
if (docHeadings.length > 0) {
  // The section being read is the last one whose heading has passed the upper third. A section at
  // the end of the page may never get there: the one just chosen counts while it is in sight.
  const markCurrent = () => {
    const page = document.documentElement;
    const atEnd = page.scrollTop + window.innerHeight >= page.scrollHeight - 2;
    const top = (heading) => heading.getBoundingClientRect().top;
    const current =
      (atEnd && docHeadings.find((heading) => heading.matches(':target') && top(heading) >= 0)) ||
      docHeadings.findLast((heading) => top(heading) < window.innerHeight * 0.3);
    for (const toc of tocs) {
      toc.querySelector('[aria-current]')?.removeAttribute('aria-current');
      const link = current && toc.querySelector(`a[href="#${CSS.escape(current.id)}"]`);
      link?.setAttribute('aria-current', 'true');
      revealInList(toc, link);
    }
  };
  document.addEventListener('scrollend', markCurrent);
  const observer = new IntersectionObserver(markCurrent, { rootMargin: '0px 0px -70% 0px' });
  for (const heading of docHeadings) observer.observe(heading);
}

const docsNavigation = document.querySelector('.docs-navigation');
if (docsNavigation)
  revealInList(docsNavigation, docsNavigation.querySelector('.docs-sidebar [aria-current]'));

// On a phone the list of sections lies over the article; choosing a section closes it.
for (const toc of document.querySelectorAll('.doc-mobile-toc'))
  toc.addEventListener('click', (event) => {
    if (event.target.closest('a')) toc.open = false;
  });

/** Finds sections by any word in them and marks the word in the article. */
const initSectionFind = (toc, input) => {
  const article = document.querySelector('.doc-article [data-copy-label]');
  const nodes = [];
  const sections = new Map();
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  let section = null;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const heading = node.parentElement.closest('h2, h3, h4');
    if (heading) section = heading.id;
    const text = node.data.toLowerCase();
    nodes.push([node, text]);
    if (section) sections.set(section, `${sections.get(section) ?? ''} ${text}`);
  }
  const mark = (query) => {
    if (!window.Highlight) return;
    const found = new Highlight();
    for (const [node, text] of query ? nodes : [])
      for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + query.length);
        found.add(range);
      }
    CSS.highlights.set('docs-find', found);
  };
  const links = [...toc.querySelectorAll('a')];
  input.addEventListener('input', () => {
    const query = input.value.trim().toLowerCase();
    let count = 0;
    for (const link of links) {
      link.hidden = !sections.get(decodeURIComponent(link.hash.slice(1)))?.includes(query);
      if (!link.hidden) count += 1;
    }
    toc.querySelector('[data-toc-count]').textContent = query
      ? siteCopy.docsFindCount.replace('{count}', String(count))
      : '';
    mark(query.length > 1 ? query : '');
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') links.find((link) => !link.hidden)?.click();
  });
};
for (const toc of tocs) {
  const input = toc.querySelector('[data-toc-find]');
  // The text of a long page is read on the first use, not on every visit.
  input?.addEventListener('focus', () => initSectionFind(toc, input), { once: true });
}
