import { wrapHarness } from './harness.mjs';

const activateSearch = ({ w, d, q, qa, check }, trigger, dialog) => {
  check(qa('[data-docs-search-open]').length === 1, 'Expected one shared search trigger');
  check(qa('[data-docs-search-dialog]').length === 1, 'Expected one search dialog');
  const label = d.documentElement.lang === 'ko' ? '문서 검색...' : 'Search docs...';
  check(
    trigger.querySelector('span').textContent === label,
    'Search trigger label is not localized',
  );
  check(trigger.getAttribute('aria-controls') === dialog.id, 'Search dialog association missing');
  check(trigger.tabIndex === 0 && !trigger.disabled, 'Search button is not keyboard focusable');
  check(
    trigger.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
    'Search button hidden',
  );
  const rect = trigger.getBoundingClientRect();
  if (w.innerWidth <= 780) {
    check(!q('.docs-mobile-nav').open, 'Mobile navigation should start collapsed');
    check(rect.height >= 44, 'Search button is too small for touch');
  }
  check(
    rect.width > 0 &&
      rect.height > 0 &&
      rect.left >= 0 &&
      rect.right <= w.innerWidth &&
      rect.top >= 0 &&
      rect.bottom <= w.innerHeight,
    'Search button is outside the viewport',
  );
  trigger.focus();
  check(d.activeElement === trigger, 'Search button could not receive focus');
  trigger.blur();

  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const target = d.elementFromPoint(x, y);
  check(trigger.contains(target), 'Search button is obscured or not pointer-actionable');
  target.dispatchEvent(new w.MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
};

const checkShortcut = ({ w, d, check }, dialog, input, opener, modifier, returnFocus = opener) => {
  opener.focus({ preventScroll: true });
  check(d.activeElement === opener, 'Expected focus before search shortcut');
  const event = new w.KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    key: 'k',
    [modifier]: true,
  });
  opener.dispatchEvent(event);
  check(event.defaultPrevented, 'Search shortcut did not prevent the default action');
  check(dialog.open && d.activeElement === input, `${modifier}+K did not open the search dialog`);
  dialog.close();
  check(d.activeElement === returnFocus, 'Search shortcut did not restore focus');
};

const checkCodeCopy = async ({ w, d, qa, check, until, mockClipboard }) => {
  const [first, second] = qa('.doc-article pre .copy-code');
  const labels = first.closest('[data-copy-label]').dataset;
  const status = (button) => button.parentElement.querySelector('[role="status"]');
  const writes = [];
  mockClipboard((text) => new Promise((resolve, reject) => writes.push({ text, resolve, reject })));
  const timers = new Map();
  let nextTimer = 0;
  const schedule = w.setTimeout;
  const cancel = w.clearTimeout;
  w.setTimeout = (fn, ms, ...args) => {
    if (ms !== 1200) return schedule(fn, ms, ...args);
    const id = --nextTimer;
    timers.set(id, fn);
    return id;
  };
  w.clearTimeout = (id) => {
    if (id < 0) timers.delete(id);
    else cancel(id);
  };
  first.focus();
  first.click();
  writes[0].resolve();
  await until(() => first.textContent === labels.copiedLabel, 'Copy did not succeed');
  check(status(first)?.textContent === labels.copiedLabel, 'Copy success was not announced');
  check(d.activeElement === first, 'Copy moved focus');
  first.click();
  first.click();
  writes[2].reject(Error('Denied'));
  await until(() => first.textContent === labels.copyFailedLabel, 'Copy denial was not shown');
  check(d.activeElement === first, 'Copy denial moved focus');
  writes[1].resolve();
  second.click();
  writes[3].resolve();
  await until(() => second.textContent === labels.copiedLabel, 'Second block copy failed');
  check(
    status(first).textContent === labels.copyFailedLabel &&
      first.textContent === labels.copyFailedLabel &&
      status(second).textContent === labels.copiedLabel,
    'An older response or another block replaced clipboard feedback',
  );
  w.setTimeout = schedule;
  w.clearTimeout = cancel;
  check(timers.size === 2, 'Only the latest result per block should reset');
  for (const reset of timers.values()) reset();
  for (const [button, write] of [
    [first, writes[0]],
    [second, writes[3]],
  ]) {
    check(
      status(button).textContent === '' && button.textContent === labels.copyLabel,
      'Copy feedback did not reset',
    );
    check(
      write.text === button.parentElement.querySelector('code').textContent,
      'Copied text must match the code block',
    );
  }
  Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: undefined });
  d.execCommand = () => false;
  first.focus();
  first.click();
  await until(() => status(first).textContent === labels.copyFailedLabel, 'Fallback failure lost');
  check(d.activeElement === first, 'Temporary clipboard field lost focus on removal');
};

const checkSections = async ({ qa, check, until }) => {
  const [first, ...rest] = qa('.doc-article h2[id]');
  for (const heading of [rest.at(-1), first]) {
    const link = qa('[data-toc] a').find((a) => decodeURIComponent(a.hash.slice(1)) === heading.id);
    link.click();
    const current = () =>
      qa('[data-toc] [aria-current="true"]').map((a) => decodeURIComponent(a.hash.slice(1)));
    await until(
      () => current().length === 2 && current().every((id) => id === heading.id),
      () => `Section ${heading.id} is not current: ${current()}`,
    );
  }
  check(!qa('.doc-mobile-toc')[0].open, 'Choosing a section must close the list on a phone');
};

const runDocsChecks = async (ctx) => {
  const { w, d, q, qa, until, check } = ctx;
  const trigger = q('[data-docs-search-open]');
  const dialog = q('[data-docs-search-dialog]');
  const inp = q('[data-docs-search-input]');
  activateSearch(ctx, trigger, dialog);
  await until(
    () => dialog.open && qa('[data-docs-search-results] a').length >= 1,
    'Docs search dialog failed',
    150,
  );
  check(d.activeElement === inp, 'Pointer activation did not focus the search field');
  for (const command of ['ashfox doctor', 'ashfox --version']) {
    inp.value = command;
    inp.dispatchEvent(new w.Event('input', { bubbles: true }));
    const paths = qa('[data-docs-search-results] a').map((link) => link.pathname);
    const prefix = d.documentElement.lang === 'ko' ? '/ko' : '';
    for (const guide of ['install', 'cli']) {
      check(paths.includes(`${prefix}/docs/guides/${guide}/`), `Missing ${guide} for ${command}`);
    }
  }
  inp.value = 'sound';
  inp.dispatchEvent(new w.Event('input', { bubbles: true }));
  await until(
    () => qa('[data-docs-search-results] a').some((a) => a.href.includes('sound')),
    'Docs search filter failed',
    150,
  );
  dialog.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  check(!dialog.open, 'Search did not close when the backdrop was activated');
  check(d.activeElement === trigger, 'Pointer activation did not restore search button focus');
  checkShortcut(ctx, dialog, inp, q('.doc-breadcrumb a'), 'ctrlKey');
  checkShortcut(ctx, dialog, inp, trigger, 'metaKey');
  trigger.blur();
  checkShortcut(ctx, dialog, inp, d.body, 'ctrlKey', trigger);
  check(qa('.doc-article pre .copy-code').length >= 1, 'Docs code copy buttons missing');
  await checkCodeCopy(ctx);
  await checkSections(ctx);
  return 'passed: docs search + copy + toc';
};

const checkTableScroll = async ({ w, d, qa, check, until }) => {
  const tables = qa('.doc-article table');
  let overflow = 0;
  for (const table of tables) {
    const frame = table.parentElement;
    const bounds = frame.getBoundingClientRect();
    check(bounds.left >= 0 && bounds.right <= w.innerWidth + 1, 'Table frame exceeds viewport');
    if (frame.scrollWidth <= frame.clientWidth) {
      await until(() => frame.tabIndex === -1, 'Fitting table adds an unnecessary tab stop');
      continue;
    }
    check(frame.tabIndex === 0, 'Wide table must be in the tab order');
    overflow++;
    check(
      w.getComputedStyle(frame).overflowX === 'auto',
      'Wide table must support local scrolling',
    );
    frame.focus({ preventScroll: true });
    check(d.activeElement === frame, 'Wide table cannot receive keyboard focus');
    frame.scrollLeft = frame.scrollWidth;
    const last = table.rows[0].cells[table.rows[0].cells.length - 1];
    check(
      frame.scrollLeft > 0 && last.getBoundingClientRect().right <= bounds.right + 1,
      'Last column is outside the scrollable area',
    );
    frame.scrollLeft = 0;
  }
  check(
    tables.length > 0 && (w.innerWidth > 320 || overflow > 0),
    'Expected real reference tables',
  );
  check(w.scrollX === 0, 'Table widened the page');
  const [find] = qa('[data-toc-find]');
  if (find) {
    const sections = () => [...find.closest('[data-toc]').querySelectorAll('a:not([hidden])')];
    const all = sections().length;
    find.dispatchEvent(new w.Event('focus'));
    find.value = 'ambience_layer';
    find.dispatchEvent(new w.Event('input', { bubbles: true }));
    check(
      sections().length > 0 &&
        sections().length < all &&
        sections().some((link) => link.hash === '#ambience-layer'),
      'Find on this page must list only the sections with the word',
    );
  }
  return `passed: ${overflow} wide tables of ${tables.length}`;
};

export const docsHarness = wrapHarness({
  src: '/ko/docs/guides/install/',
  helpers: { activateSearch, checkShortcut, checkCodeCopy, checkSections, runDocsChecks },
  entry: 'runDocsChecks',
});

export const docsTableHarness = wrapHarness({
  src: '/docs/language/reference/',
  helpers: { checkTableScroll },
  entry: 'checkTableScroll',
});
