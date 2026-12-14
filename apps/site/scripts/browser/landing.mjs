import { wrapHarness } from './harness.mjs';
import { landingLayoutHelpers } from './landingLayout.mjs';

const revealScene = async ({ w, q, until, check, pageErrors }, domain) => {
  const scene = q(`[data-scene="${domain}"]`);
  check(scene, `Scene ${domain} missing`);
  scene.scrollIntoView({ behavior: 'instant', block: 'center' });
  if (!w.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    try {
      await until(
        () => scene.classList.contains('is-built'),
        `Scene ${domain} did not reveal`,
        1200,
      );
    } catch {
      const diag = `isIn=${scene.classList.contains('is-in')},isTyped=${scene.classList.contains('is-typed')},scrollY=${Math.round(w.scrollY)},errs=${pageErrors?.length ?? 0}`;
      throw Error(`Scene ${domain} did not reveal (${diag})`);
    }
  }
  const request = scene.querySelector('.scene-request');
  const label = request.querySelector('.scene-sr')?.textContent || request.textContent;
  check(
    request.textContent.includes(label.trim()) && label.trim().length > 20,
    `Scene ${domain} request did not finish typing`,
  );
  return scene;
};

const checkScenePreviewLabel = async ({ w, d, check }, scene, host) => {
  // Fast-layout cases skip automatic asset loads. Mount a tiny glTF in the real viewer to
  // test the localized name on the rendered canvas without compiling or streaming a world.
  if (document.documentElement.dataset.fastLayout !== 'true' || w.innerWidth < 1400) return;
  const { status, viewer } = await w.ashfoxWhenViewer();
  check(status === 'ready', 'Viewer did not initialize');
  const src =
    'data:application/json,' +
    encodeURIComponent(
      JSON.stringify({
        asset: { version: '2.0' },
        scenes: [{ nodes: [] }],
        scene: 0,
      }),
    );
  const controller = await viewer.mountScene(host, src, { domain: host.dataset.stageDomain });
  check(controller, 'Label fixture failed to mount');
  try {
    const title = scene.querySelector('figcaption strong').textContent.trim();
    const suffix =
      d.documentElement.lang === 'ko' ? '인터랙티브 3D 미리 보기' : 'interactive 3D preview';
    check(
      host.querySelector('canvas')?.getAttribute('aria-label') === `${title} ${suffix}`,
      `Unexpected preview accessible name for ${title}`,
    );
  } finally {
    controller.dispose();
  }
};

const checkSceneModel = async (ctx, domain) => {
  const { until, check } = ctx;
  const scene = await revealScene(ctx, domain);
  const host = scene.querySelector('[data-stage-model]');
  check(
    host?.querySelector('.stage-poster')?.alt ===
      scene.querySelector('figcaption strong').textContent,
    `Scene ${domain} poster must use the localized asset name`,
  );
  check(host?.querySelector('.scene-loading'), `Scene ${domain} has no loading indicator`);
  const isMissingCase =
    document.documentElement.dataset.fastLayout !== 'true' &&
    document.documentElement.dataset.missing === 'true';
  if (isMissingCase && domain === 'model') {
    await until(() => host.dataset.phase === 'failed', 'Missing model must report failure', 600);
    check(
      host.dataset.ready !== 'true' && !host.querySelector('img').hidden,
      'Missing model must keep the poster visible',
    );
    return null;
  }
  if (!isMissingCase) {
    check(!host.querySelector('img').hidden, `Scene ${domain} poster must stay visible`);
  }
  check(host.getBoundingClientRect().height >= 280, `Scene ${domain} view must stay prominent`);
  await checkScenePreviewLabel(ctx, scene, host);
  return { scene, host };
};

const checkSpriteGallery = async (ctx) => {
  const { w, d, check } = ctx;
  const sprites = await revealScene(ctx, 'sprite');
  const images = [...sprites.querySelectorAll('.stage-sprites img')];
  check(images.length === 6, 'Sprite gallery must show all six sprites');
  const catalog = await (await w.fetch('/media/catalog/catalog.json')).json();
  const names = new Map(
    catalog.map((entry) => [entry.outputHref, entry.name[d.documentElement.lang]]),
  );
  for (const img of images) {
    check(img.alt === names.get(img.getAttribute('src')), 'Sprite alt must use its localized name');
    await ctx.until(() => img.complete && img.naturalWidth > 0, `Sprite ${img.alt} did not load`);
    const rect = img.getBoundingClientRect();
    const figure = img.closest('figure').getBoundingClientRect();
    check(
      rect.width > 0 &&
        rect.height > 0 &&
        rect.left >= figure.left &&
        rect.right <= figure.right &&
        rect.top >= figure.top &&
        rect.bottom <= figure.bottom,
      `Sprite ${img.alt} must fit inside its figure`,
    );
    check(
      rect.left >= 0 && rect.right <= d.documentElement.clientWidth,
      `Sprite ${img.alt} must fit inside the viewport width`,
    );
    check(
      w.getComputedStyle(img).imageRendering === 'pixelated',
      'Sprites must render with image-rendering: pixelated',
    );
  }
};

const checkStage = async (ctx) => {
  const { d, q, check } = ctx;
  const order = [...d.querySelectorAll('[data-scene]')].map((scene) => scene.dataset.scene);
  check(order.join() === 'model,structure,world,vfx,sprite,sound', 'Scene order mismatch');
  check(!q('[data-stage-tab]') && !q('.how-agents'), 'Retired stage tabs or agent list present');
  for (const scene of d.querySelectorAll('[data-scene]')) {
    const code = scene.querySelector('.scene-code');
    check(
      code.tabIndex === 0 && code.textContent.trim().length > 40 && code.querySelector('.tok-kw'),
      `Scene ${scene.dataset.scene} source must be highlighted and keyboard scrollable`,
    );
    check(
      /github\.com\/.+\/blob\/main\/.+\.ashfox$/u.test(scene.querySelector('.scene-bar a').href),
      `Scene ${scene.dataset.scene} full source link mismatch`,
    );
  }

  await checkSceneModel(ctx, 'model');
  const structure = await checkSceneModel(ctx, 'structure');
  if (structure) {
    const interior = structure.scene.querySelector('[data-stage-section="interior"]');
    interior.click();
    check(interior.getAttribute('aria-pressed') === 'true', 'Interior toggle did not press');
    const exterior = structure.scene.querySelector('[data-stage-section="exterior"]');
    exterior.click();
    check(exterior.getAttribute('aria-pressed') === 'true', 'Exterior toggle did not press');
  }
  await checkSceneModel(ctx, 'world');
  await checkSceneModel(ctx, 'vfx');

  await checkSpriteGallery(ctx);

  const sound = await revealScene(ctx, 'sound');
  const play = sound.querySelector('[data-stage-audio]');
  play.click();
  check(
    play.getAttribute('aria-pressed') === 'true' && play.textContent === play.dataset.pauseLabel,
    'Sound play toggle did not start',
  );
  play.click();
  check(play.getAttribute('aria-pressed') === 'false', 'Sound toggle did not stop');
};

const checkHeroBackdrop = async ({ w, q, check }) => {
  const host = q('[data-hero-world]');
  check(host?.dataset.worldSrc.includes('window.world.json'), 'Hero world window missing');
  if (w.innerWidth <= 720) {
    check(!host.querySelector('canvas'), 'Small screens must skip the 3D backdrop');
  }
};

const checkSectionsAndReveal = async ({ w, d, q, until, check }) => {
  check(q('h1').textContent === 'Assets as Code.', 'Landing H1 mismatch');
  check(d.querySelectorAll('#how .how-step').length === 3, 'Expected 3 how-it-works steps');
  const engines = [...d.querySelectorAll('#engines .engine-row a')];
  const prefix = d.documentElement.lang === 'ko' ? '/ko' : '';
  check(
    engines.length === 4 &&
      engines.every((link) => link.getAttribute('href').startsWith(`${prefix}/docs/guides/`)),
    'Engine row links mismatch',
  );
  if (w.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  q('#engines').scrollIntoView({ behavior: 'instant', block: 'start' });
  await until(() => q('#engines').classList.contains('is-in'), 'Scroll reveal did not trigger');
};

const runLandingChecks = async (ctx) => {
  const { w, d, check } = ctx;
  const pageErrors = [];
  ctx.pageErrors = pageErrors;
  w.addEventListener('error', (event) => pageErrors.push(event.message || 'Runtime error'));
  w.addEventListener('unhandledrejection', (event) => pageErrors.push(String(event.reason)));
  checkSetupLayout(ctx);
  await checkClipboardCopy(ctx);
  await checkHeroViewportLayout(ctx);
  checkResponsiveTypography(ctx);
  await checkLanguageMenu(ctx);
  await checkHeroBackdrop(ctx);
  await checkStage(ctx);
  await checkSectionsAndReveal(ctx);
  check(pageErrors.length === 0, `Uncaught page errors: ${pageErrors.join('; ')}`);
  check(d.documentElement.scrollWidth <= w.innerWidth + 1, 'Horizontal overflow');
  document.documentElement.dataset.result = 'passed';
  document.querySelector('#status').textContent =
    'passed: hero, setup copy, scenes, section cut, sprites, sound, layout';
};

export const landingHarness = wrapHarness({
  src: '/',
  htmlAttrs: 'data-missing="false"',
  helpers: {
    ...landingLayoutHelpers,
    revealScene,
    checkScenePreviewLabel,
    checkSceneModel,
    checkSpriteGallery,
    checkStage,
    checkHeroBackdrop,
    checkSectionsAndReveal,
    runLandingChecks,
  },
  entry: 'runLandingChecks',
});
