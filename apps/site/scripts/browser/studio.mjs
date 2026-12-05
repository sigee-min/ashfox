import { wrapHarness } from './harness.mjs';
import { studioStageHelpers } from './studioChecks.mjs';

const checkStdlibDomainsAndSearch = async ({ w, q, qa, until, check }) => {
  q('[data-studio-mode-btn="gallery"]').click();
  q('[data-source-tab="stdlib"]').click();
  await until(
    () => qa('[data-stdlib-card]').length === 211 && w.location.search.includes('source=stdlib'),
    'Stdlib catalog did not load 211 cards',
  );
  const visibleStd = () =>
    qa('[data-stdlib-card]').filter((c) => !c.hidden && w.getComputedStyle(c).display !== 'none')
      .length;
  check(visibleStd() === 211, 'Expected 211 visible stdlib cards');
  for (const [domain, expected] of [
    ['core', 24],
    ['model', 67],
    ['structure', 22],
    ['vfx', 41],
    ['sprite', 25],
    ['sound', 32],
    ['all', 211],
  ]) {
    q(`[data-stdlib-domain-tab="${domain}"]`).click();
    check(
      visibleStd() === expected,
      `Expected ${expected} stdlib cards for ${domain}, got ${visibleStd()}`,
    );
  }
  q('[data-stdlib-domain-tab="model"]').click();
  check(q('[data-category-chip="rig"]'), 'Category chips did not populate for stdlib model domain');
  q('[data-category-chip="rig"]').click();
  check(visibleStd() > 0 && visibleStd() < 62, 'Stdlib category chip did not filter');
  q('[data-category-chip="all"]').click();
  const search = q('[data-studio-search]');
  search.value = 'BipedRig';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  await until(
    () => visibleStd() >= 1 && !q('[data-stdlib-card="std/model/rig/biped"]').hidden,
    'Stdlib search for BipedRig failed',
  );
};

const checkStdlibWorkbenchAndLinks = async ({ w, q, qa, until, check }, getCopied) => {
  q('[data-stdlib-card="std/model/rig/biped"]').click();
  await until(
    () =>
      !q('[data-stage-stdlib]').hidden &&
      q('[data-stdlib-specifier]').textContent === 'std/model/rig/biped',
    'Stdlib workbench did not open biped',
  );
  check(
    w.location.search.includes('source=stdlib') && w.location.search.includes('std='),
    'URL did not sync stdlib workbench deep-link',
  );
  check(
    q('[data-stdlib-import-code]').textContent === 'import "std/model/rig/biped" as biped;',
    'Stdlib import snippet mismatch',
  );
  check(
    q('[data-stdlib-cli-code]').textContent === 'ashfox library std show model/rig/biped',
    'Stdlib CLI snippet mismatch',
  );
  q('[data-stdlib-copy-import]').click();
  await until(
    () => getCopied() === 'import "std/model/rig/biped" as biped;',
    'Stdlib import copy failed',
  );
  q('[data-stdlib-copy-cli]').click();
  await until(
    () => getCopied() === 'ashfox library std show model/rig/biped',
    'Stdlib CLI copy failed',
  );
  await until(
    () => qa('[data-inspector-code] .code-line').length > 10,
    'Stdlib syntax-highlighted source missing',
  );
  q('[data-stdlib-used-asset="goblin"]').click();
  await until(
    () =>
      q('[data-studio-app]').dataset.studioSource === 'showcase' &&
      w.location.search.includes('asset=goblin') &&
      q('[data-inspector-3d] canvas'),
    'Jump from stdlib usedBy to showcase 3D workbench failed',
  );
};

const runStudioChecks = async (ctx) => {
  const pageErrors = [];
  ctx.w.addEventListener('error', (event) => pageErrors.push(event.message || 'Runtime error'));
  ctx.w.addEventListener('unhandledrejection', (event) => pageErrors.push(String(event.reason)));
  const total = await checkGalleryAndFilters(ctx);
  await checkGalleryThumbnails(ctx);
  await check3dHudControls(ctx);
  await checkClipReset(ctx);
  await checkWorldSpectator(ctx);
  await check2dStages(ctx);
  const { getCopied } = await checkAudioAndInspectorTabs(ctx);
  await checkStdlibDomainsAndSearch(ctx);
  await checkStdlibWorkbenchAndLinks(ctx, getCopied);
  ctx.check(pageErrors.length === 0, `Uncaught studio page errors: ${pageErrors.join('; ')}`);
  ctx.check(
    ctx.d.documentElement.scrollWidth <= ctx.w.innerWidth + 1,
    'Studio horizontal overflow',
  );
  document.documentElement.dataset.result = 'passed';
  document.querySelector('#status').textContent =
    `passed: studio ${total} catalog + 211 stdlib + gallery/workbench + 3d/2d/audio + tabs`;
};

const runStudioDeeplinkChecks = async ({ w, d, q, until, check }) => {
  await until(
    () =>
      q('[data-studio-app]')?.dataset.studioMode === 'workbench' && q('[data-inspector-3d] canvas'),
    'Deep-link ?asset=griffin did not open workbench',
  );
  check(
    q('[data-studio-gallery]').hidden && !q('[data-studio-workbench]').hidden,
    'Deep-link must hide gallery and show workbench',
  );
  check(d.documentElement.scrollWidth <= w.innerWidth + 1, 'Deep-link horizontal overflow');
  document.documentElement.dataset.result = 'passed';
  document.querySelector('#status').textContent = 'passed: studio ?asset=griffin deep-link';
};

const runStdlibDeeplinkChecks = async ({ w, d, q, qa, until, check }) => {
  await until(
    () =>
      q('[data-studio-app]')?.dataset.studioMode === 'workbench' &&
      !q('[data-stage-stdlib]').hidden &&
      q('[data-stdlib-specifier]')?.textContent === 'std/model/nature/tree',
    'Deep-link ?source=stdlib&std=std/model/nature/tree did not open stdlib workbench',
  );
  check(
    qa('[data-stdlib-params] table tbody tr').length === 1,
    'Duplicate params should be deduplicated for std/model/nature/tree',
  );
  const jumpBtn = q('[data-stdlib-jump-import="std/model/motion/nature"]');
  check(Boolean(jumpBtn), 'Clickable import chip missing for std/model/motion/nature');
  jumpBtn.click();
  await until(
    () => q('[data-stdlib-specifier]')?.textContent === 'std/model/motion/nature',
    'Clicking import chip did not jump to std/model/motion/nature',
  );
  check(d.documentElement.scrollWidth <= w.innerWidth + 1, 'Stdlib deep-link horizontal overflow');
  document.documentElement.dataset.result = 'passed';
  document.querySelector('#status').textContent = 'passed: studio ?source=stdlib&std= deep-link';
};

export const studioHarness = wrapHarness({
  src: '/assets/',
  helpers: {
    ...studioStageHelpers,
    checkStdlibDomainsAndSearch,
    checkStdlibWorkbenchAndLinks,
    runStudioChecks,
  },
  entry: 'runStudioChecks',
});

export const studioDeeplinkHarness = wrapHarness({
  src: '/assets/?asset=griffin',
  helpers: { runStudioDeeplinkChecks },
  entry: 'runStudioDeeplinkChecks',
});

export const studioStdlibDeeplinkHarness = wrapHarness({
  src: '/assets/?source=stdlib&std=std/model/nature/tree',
  helpers: { runStdlibDeeplinkChecks },
  entry: 'runStdlibDeeplinkChecks',
});
