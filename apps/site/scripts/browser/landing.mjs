import { wrapHarness } from './harness.mjs';
import { landingLayoutHelpers } from './landingLayout.mjs';

const sampleLiveCanvas = (w, d, q) =>
  new Promise((resolve) =>
    w.requestAnimationFrame(() => {
      const frame = d.createElement('canvas');
      frame.width = 64;
      frame.height = 64;
      frame.getContext('2d').drawImage(q('[data-live-model] canvas'), 0, 0, 64, 64);
      resolve([...frame.getContext('2d').getImageData(0, 0, 64, 64).data].join(','));
    }),
  );

const checkLiveHeroModel = async ({ w, d, q, check }) => {
  check(
    !q('[data-model-pause]') && !q('[data-native-size]'),
    'Retired preview controls must not appear',
  );
  const ready = q('[data-live-model]').dataset.ready === 'true';
  check(
    ready === (document.documentElement.dataset.missing !== 'true'),
    'Normal scenarios require a live renderer; only missing-model scenarios may fall back',
  );
  if (ready) {
    q('[data-live-model]').scrollIntoView({ behavior: 'instant', block: 'center' });
    for (let i = 0; i < 30; i += 1) await sampleLiveCanvas(w, d, q);
    let before = await sampleLiveCanvas(w, d, q);
    if (w.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      check(
        (await sampleLiveCanvas(w, d, q)) === before,
        'Reduced motion must start with a still model',
      );
      q('.view-options summary').click();
      q('[data-model-view="4.71239"]').click();
      check(
        (await sampleLiveCanvas(w, d, q)) !== before,
        'Camera alone must change a still model view',
      );
      q('.view-options summary').click();
      before = await sampleLiveCanvas(w, d, q);
    }
    q('[data-model-motion="wing_display"]').click();
    let changed = false;
    for (let i = 0; i < 30; i += 1) {
      if ((await sampleLiveCanvas(w, d, q)) !== before) {
        changed = true;
        break;
      }
    }
    check(changed, 'Selecting a motion must change rendered pixels');
    for (const button of d.querySelectorAll('[data-model-motion]')) {
      button.click();
      check(button.getAttribute('aria-pressed') === 'true', 'Motion selection failed');
    }
    q('.view-options summary').click();
    check(q('.view-options').open, 'Viewpoint controls must expand');
    for (const button of d.querySelectorAll('[data-model-view]')) {
      check(!button.disabled, 'Camera unavailable');
      button.click();
    }
  } else {
    check(
      !q('[data-live-model] img').hidden &&
        [...d.querySelectorAll('[data-model-motion]')].every((button) => button.disabled),
      'Fallback does not preserve poster',
    );
  }
  check(
    q('[data-live-model]').getBoundingClientRect().height >= 280,
    'Hero 3D stage must remain prominent',
  );
};

const checkDiffStructureAndVfx = async ({ q, until, check }) => {
  q('[data-diff-domain="structure"]').click();
  await until(() => q('[data-diff-token="scifi_airlock"]'), 'Structure diff tokens missing');
  q('[data-diff-token="scifi_airlock"]').click();
  await until(
    () =>
      q('[data-source-code]').textContent.includes('scifi_airlock') &&
      q('[data-diff-filepath]').textContent === 'showcase/assets/structures/scifi_airlock.ashfox',
    'Structure live diff did not update',
  );
  check(
    !q('[data-diff-pane="3d"]').hidden &&
      q('[data-diff-studio-link]').href.endsWith('?asset=scifi_airlock'),
    'Structure diff pane or link mismatch',
  );

  q('[data-diff-domain="vfx"]').click();
  await until(() => q('[data-diff-token="plasma_bolt"]'), 'VFX diff tokens missing');
  q('[data-diff-token="plasma_bolt"]').click();
  await until(
    () =>
      q('[data-source-code]').textContent.includes('plasma_bolt') &&
      q('[data-diff-filepath]').textContent === 'showcase/assets/vfx/plasma_bolt.ashfox',
    'VFX live diff did not update',
  );
  check(!q('[data-diff-pane="3d"]').hidden, 'VFX diff pane should stay 3D');
};

const checkDiff2dAndSfx = async ({ q, until }) => {
  q('[data-diff-domain="2d"]').click();
  await until(() => q('[data-diff-token="ui_inventory_panel"]'), '2D diff tokens missing');
  q('[data-diff-token="ui_inventory_panel"]').click();
  await until(
    () =>
      q('[data-source-code]').textContent.includes('ui_inventory_panel') &&
      new URL(q('[data-diff-image]').src).pathname.endsWith('ui-inventory-panel.png') &&
      /[?]v=[a-f0-9]{12}$/.test(q('[data-diff-image]').src),
    '2D live diff did not update',
  );
  q('[data-diff-token="oak_planks"]').click();
  await until(() => !q('[data-diff-tile]').hidden, '2D 3x3 tile diff did not render');

  q('[data-diff-domain="sfx"]').click();
  await until(() => q('[data-diff-token="claw_alt"]'), 'SFX diff tokens missing');
  q('[data-diff-token="claw_alt"]').click();
  await until(
    () =>
      q('[data-source-code]').textContent.includes('sound claw_hit') &&
      new URL(q('[data-diff-wave]').src).pathname.endsWith('claw-alternate.svg') &&
      /[?]v=[a-f0-9]{12}$/.test(q('[data-diff-wave]').src),
    'SFX live diff did not update',
  );
  q('[data-diff-token="energy"]').click();
  await until(
    () =>
      q('[data-source-code]').textContent.includes('sound energy') &&
      new URL(q('[data-diff-wave]').src).pathname.endsWith('energy.svg') &&
      /[?]v=[a-f0-9]{12}$/.test(q('[data-diff-wave]').src),
    'SFX energy diff did not update',
  );
};

const checkDiffStage = async (ctx) => {
  const { q, check } = ctx;
  const sourcePanel = q('.source-window');
  const codeArea = q('.source-code pre');
  check(
    !sourcePanel.querySelector('details') && codeArea.getBoundingClientRect().height > 0,
    'Source must be visible without expanding',
  );
  check(codeArea.tabIndex === 0, 'Code scrolling must be keyboard accessible');
  const sourceHeight = sourcePanel.getBoundingClientRect().height;
  await checkDiffStructureAndVfx(ctx);
  await checkDiff2dAndSfx(ctx);
  check(
    Math.abs(sourcePanel.getBoundingClientRect().height - sourceHeight) < 2,
    'Source tabs must preserve panel height',
  );
  q('[data-diff-domain="model"]').click();
};

const checkWorkflowAndReveal = async ({ w, d, q, until, check }) => {
  check(q('h1').textContent === 'Assets as Code.', 'Landing H1 mismatch');
  const voxelCanvas = q('.hero-voxel-canvas');
  check(
    voxelCanvas &&
      voxelCanvas.getBoundingClientRect().width > 0 &&
      voxelCanvas.getBoundingClientRect().height > 0,
    'Hero voxel canvas missing or zero-sized',
  );
  check(q('#workflow .audit-terminal'), 'Audit terminal is missing');
  const proofPoints = d.querySelectorAll('#workflow .audit-proof-point');
  const workflowLinks = [...d.querySelectorAll('#workflow .audit-proof-point a')].map((a) =>
    a.getAttribute('href'),
  );
  check(proofPoints.length === 3, 'Expected 3 audit proof points in workflow section');
  check(
    workflowLinks.length === 3 &&
      workflowLinks[0].endsWith('/docs/guides/observe/') &&
      workflowLinks[1].endsWith('/docs/language/reference/') &&
      workflowLinks[2].endsWith('/docs/guides/sdk/'),
    'Workflow doc links mismatch',
  );
  q('#domains').scrollIntoView({ behavior: 'instant', block: 'start' });
  await until(
    () => q('#domains [data-reveal]')?.dataset.revealed === 'true',
    'Scroll reveal did not trigger',
  );
  if (w.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    check(
      q('#domains [data-reveal]').getAnimations().length === 0,
      'Reduced motion must skip reveal animation',
    );
  }
};

const checkReplayCycle = async (
  { w, d, q, until, check },
  index,
  replay,
  replayVideo,
  replayArticle,
) => {
  const trigger = replayArticle.querySelector('[data-replay]');
  const height = replayArticle.getBoundingClientRect().height;
  const width = replayArticle.getBoundingClientRect().width;
  trigger.focus();
  trigger.click();
  check(
    replay.open && d.body.classList.contains('replay-open'),
    'Replay must open a modal and lock background scrolling',
  );
  check(replay.contains(d.activeElement), 'Focus must enter replay');
  check(q('[data-replay-title]').textContent === trigger.dataset.replayName, 'Wrong replay title');
  check(
    replayVideo.src === trigger.href && replayVideo.poster.endsWith(trigger.dataset.replayPoster),
    'Wrong replay video or poster',
  );
  check(
    replayVideo.controls && !replayVideo.autoplay && replayVideo.paused,
    'Replay must use explicit playback',
  );
  check(
    replayArticle.getBoundingClientRect().width === width,
    'Replay must preserve card width when locking scroll',
  );
  check(
    replayArticle.getBoundingClientRect().height === height &&
      !replayArticle.querySelector('details'),
    'Replay must not expand the card',
  );
  check(q('[data-replay-file]').href === trigger.href, 'Direct replay fallback missing');
  await replayVideo.play();
  await until(
    () => !replayVideo.paused && replayVideo.readyState >= 2,
    'Replay video did not play',
  );
  if (index === 0) q('[data-replay-close]').click();
  else if (index === 1) replay.dispatchEvent(new w.Event('cancel', { cancelable: true }));
  else {
    replay.dispatchEvent(new w.PointerEvent('pointerdown', { clientX: 0, clientY: 0 }));
    replay.dispatchEvent(new w.MouseEvent('click', { clientX: 0, clientY: 0 }));
  }
  await until(() => !replay.open && !replayVideo.hasAttribute('src'), 'Closing must unload video');
  check(
    replayVideo.paused && !d.body.classList.contains('replay-open') && d.activeElement === trigger,
    'Closing must stop replay, unlock scroll and restore focus',
  );
};

const checkReplayDialog = async (ctx) => {
  const { q, until, check } = ctx;
  const replay = q('[data-replay-dialog]');
  const replayVideo = q('[data-replay-video]');
  check(
    !replay.open && !replayVideo.hasAttribute('src'),
    'Replay must start closed without loading video',
  );
  const replayArticle = q('[data-replay]').closest('article');
  for (let index = 0; index < 3; index += 1) {
    await checkReplayCycle(ctx, index, replay, replayVideo, replayArticle);
  }
  const replayTrigger = q('[data-replay]');
  replayTrigger.click();
  replayVideo.src = '/missing-replay.mp4';
  void replayVideo.play().catch(() => {});
  await until(
    () => !q('[data-replay-error]').hidden,
    'Video failure must explain the direct-file fallback',
  );
  q('[data-replay-close]').click();
  await until(() => !replayVideo.hasAttribute('src'), 'Failed replay must still close');
  replayTrigger.click();
  check(
    q('[data-replay-error]').hidden && replayVideo.src === replayTrigger.href,
    'Reopening must clear the error and restore the chosen video',
  );
  q('[data-replay-close]').click();
  await until(() => !replayVideo.hasAttribute('src'), 'Reopened replay must close');
};

const runLandingChecks = async (ctx) => {
  const { w, d, q, until, check } = ctx;
  const pageErrors = [];
  w.addEventListener('error', (event) => pageErrors.push(event.message || 'Runtime error'));
  w.addEventListener('unhandledrejection', (event) => pageErrors.push(String(event.reason)));
  const copy = JSON.parse(d.body.dataset.siteCopy);
  await until(
    () =>
      q('[data-live-model]')?.dataset.ready === 'true' ||
      q('[data-model-status]')?.textContent === copy.modelFailed,
    'No model or fallback',
  );
  check(!q('.asset-rail') && !q('.hero-examples'), 'Retired example navigation must not appear');
  check(
    !q('[data-quickstart-tabs]') &&
      !q('[data-quickstart-tab]') &&
      !q('#qs-panel-cli') &&
      !q('[data-copy-cli]'),
    'Retired CLI quickstart tabs must not appear',
  );
  checkSetupLayout(ctx);
  const { getCopiedText } = await checkClipboardCopy(ctx);
  await checkEngineTabs(ctx, getCopiedText);
  await checkHeroViewportLayout(ctx);
  checkResponsiveTypography(ctx);
  await checkLanguageMenu(ctx);
  await checkLiveHeroModel(ctx);
  await checkDiffStage(ctx);
  await checkWorkflowAndReveal(ctx);
  await checkReplayDialog(ctx);
  check(pageErrors.length === 0, `Uncaught page errors: ${pageErrors.join('; ')}`);
  check(d.documentElement.scrollWidth <= w.innerWidth + 1, 'Horizontal overflow');
  document.documentElement.dataset.result = 'passed';
  document.querySelector('#status').textContent =
    'passed: live model/fallback, motion, views, native PNG, source, sound, responsive layout';
};

export const landingHarness = wrapHarness({
  src: '/',
  htmlAttrs: 'data-missing="false"',
  helpers: {
    ...landingLayoutHelpers,
    sampleLiveCanvas,
    checkLiveHeroModel,
    checkDiffStructureAndVfx,
    checkDiff2dAndSfx,
    checkDiffStage,
    checkWorkflowAndReveal,
    checkReplayCycle,
    checkReplayDialog,
    runLandingChecks,
  },
  entry: 'runLandingChecks',
});
