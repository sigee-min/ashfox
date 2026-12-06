import { wrapHarness } from './harness.mjs';
import { landingLayoutHelpers } from './landingLayout.mjs';

const sampleCanvas = (w, d, canvas) =>
  new Promise((resolve) =>
    w.requestAnimationFrame(() => {
      const frame = d.createElement('canvas');
      frame.width = 32;
      frame.height = 32;
      frame.getContext('2d').drawImage(canvas, 0, 0, 32, 32);
      resolve([...frame.getContext('2d').getImageData(0, 0, 32, 32).data].join(','));
    }),
  );

const waitForPixelChange = async (w, d, canvas, before, frames = 90) => {
  for (let i = 0; i < frames; i += 1) {
    await new Promise((r) => setTimeout(r, 35));
    if ((await sampleCanvas(w, d, canvas)) !== before) return true;
  }
  return false;
};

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

const checkSceneModel = async (ctx, domain) => {
  const { w, d, until, check } = ctx;
  const scene = await revealScene(ctx, domain);
  const host = scene.querySelector('[data-stage-model]');
  check(host?.querySelector('.scene-loading'), `Scene ${domain} has no loading indicator`);
  if (document.documentElement.dataset.fastLayout === 'true') {
    check(!host.querySelector('img').hidden, `Scene ${domain} poster must stay visible`);
    return null;
  }
  if (document.documentElement.dataset.missing === 'true' && domain === 'model') {
    await until(() => host.dataset.phase === 'failed', 'Missing model must report failure', 600);
    check(
      host.dataset.ready !== 'true' && !host.querySelector('img').hidden,
      'Missing model must keep the poster visible',
    );
    return null;
  }
  await until(() => host.dataset.ready === 'true', `Scene ${domain} did not render`, 1200);
  const canvas = host.querySelector('canvas');
  check(canvas && host.querySelector('img').hidden, `Scene ${domain} canvas missing`);
  check(host.getBoundingClientRect().height >= 280, `Scene ${domain} view must stay prominent`);
  if (!w.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const before = await sampleCanvas(w, d, canvas);
    check(await waitForPixelChange(w, d, canvas, before), `Scene ${domain} must animate or orbit`);
  }
  return { scene, host, canvas };
};

const checkStage = async (ctx) => {
  const { w, d, q, check } = ctx;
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

  const model = await checkSceneModel(ctx, 'model');
  const structure = await checkSceneModel(ctx, 'structure');
  if (structure) {
    const before = await sampleCanvas(w, d, structure.canvas);
    const interior = structure.scene.querySelector('[data-stage-section="interior"]');
    interior.click();
    check(interior.getAttribute('aria-pressed') === 'true', 'Interior toggle did not press');
    check(
      await waitForPixelChange(w, d, structure.canvas, before),
      'Interior section cut must change the render',
    );
    structure.scene.querySelector('[data-stage-section="exterior"]').click();
  }
  if (model) {
    check(
      model.host.dataset.ready === 'true' && model.host.contains(model.canvas),
      'Live views must stay mounted after scrolling past them',
    );
  }
  await checkSceneModel(ctx, 'world');
  await checkSceneModel(ctx, 'vfx');

  const sprites = await revealScene(ctx, 'sprite');
  const images = [...sprites.querySelectorAll('.stage-sprites img')];
  check(images.length >= 4, 'Sprite gallery must show several sprites');
  for (const img of images) {
    await ctx.until(() => img.complete && img.naturalWidth > 0, `Sprite ${img.alt} did not load`);
    check(
      w.getComputedStyle(img).imageRendering === 'pixelated',
      'Sprites must render with image-rendering: pixelated',
    );
  }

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

const checkHeroBackdrop = async ({ w, q, until, check }) => {
  const host = q('[data-hero-world]');
  check(host?.dataset.worldSrc.includes('window.world.json'), 'Hero world window missing');
  if (w.innerWidth <= 720) {
    check(!host.querySelector('canvas'), 'Small screens must skip the 3D backdrop');
    return;
  }
  if (document.documentElement.dataset.fastLayout === 'true') return;
  await until(() => host.dataset.ready === 'true', 'Hero world backdrop did not render', 1800);
  const rect = host.querySelector('canvas').getBoundingClientRect();
  check(rect.width > 0 && rect.height > 0, 'Hero world canvas is zero-sized');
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
    'passed: hero world, setup copy, scenes, live 3D outputs, section cut, sprites, sound, layout';
};

export const landingHarness = wrapHarness({
  src: '/',
  htmlAttrs: 'data-missing="false"',
  helpers: {
    ...landingLayoutHelpers,
    sampleCanvas,
    waitForPixelChange,
    revealScene,
    checkSceneModel,
    checkStage,
    checkHeroBackdrop,
    checkSectionsAndReveal,
    runLandingChecks,
  },
  entry: 'runLandingChecks',
});
