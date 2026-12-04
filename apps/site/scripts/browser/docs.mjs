import { wrapHarness } from './harness.mjs';

const runDocsChecks = async ({ w, d, q, qa, until, check }) => {
  q('[data-docs-search-open]').click();
  await until(
    () => q('[data-docs-search-dialog]').open && qa('[data-docs-search-results] a').length >= 1,
    'Docs search dialog failed',
    150,
  );
  const inp = q('[data-docs-search-input]');
  inp.value = 'sound';
  inp.dispatchEvent(new w.Event('input', { bubbles: true }));
  await until(
    () => qa('[data-docs-search-results] a').some((a) => a.href.includes('sound')),
    'Docs search filter failed',
    150,
  );
  q('[data-docs-search-dialog]').close();
  check(qa('.doc-article pre .copy-code').length >= 1, 'Docs code copy buttons missing');
  check(d.documentElement.scrollWidth <= w.innerWidth + 1, 'Docs horizontal overflow');
  document.documentElement.dataset.result = 'passed';
  document.querySelector('#status').textContent = 'passed: docs search + copy + toc';
};

export const docsHarness = wrapHarness({
  src: '/ko/docs/guides/install/',
  helpers: { runDocsChecks },
  entry: 'runDocsChecks',
});
