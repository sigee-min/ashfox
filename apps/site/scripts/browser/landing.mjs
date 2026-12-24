import { wrapHarness } from './harness.mjs';
import { landingLayoutHelpers } from './landingLayout.mjs';

const threeRequests = ({ w }) =>
  w.performance
    .getEntriesByType('resource')
    .map(({ name }) => new URL(name).pathname)
    .filter((name) =>
      /viewer-|basis_transcoder|\.(?:glb|ktx2|jsonl|pack)$|\/current\.json$/u.test(name),
    );

const checkStaysStill = async (ctx) => {
  const { w, d, q, qa, until, check } = ctx;
  const step = Math.round(w.innerHeight / 2);
  for (let y = 0; y < d.documentElement.scrollHeight; y += step) {
    w.scrollTo({ top: y, behavior: 'instant' });
    await new Promise((r) => setTimeout(r, 30));
  }
  w.scrollTo({ top: 0, behavior: 'instant' });
  const harbor = q('[data-harbor]');
  const loaded = () => w.performance.getEntriesByType('resource').map(({ name }) => name);
  check(harbor.currentSrc.includes('-day-'), 'The harbor must start by day in both looks');
  check(!loaded().some((name) => name.includes('-low-')), 'Low sun must load only when chosen');
  for (const time of qa('[data-times] input').reverse()) {
    time.click();
    await until(
      () => harbor.currentSrc.includes(`-${time.value}-`) && harbor.complete,
      `Time ${time.value} did not load`,
    );
    const phone = w.innerWidth <= 720 ? 'phone' : 'wide';
    check(harbor.currentSrc.includes(`harbor-${phone}-`), 'The screen needs its own camera');
  }
  check(threeRequests(ctx).length === 0, `3D loaded without a click: ${threeRequests(ctx)}`);
};

const openKind = ({ w, d, q, qa, check }, kind) => {
  const tab = q(`[role="tab"][href="#scene-${kind}"]`);
  tab.click();
  const scene = d.getElementById(`scene-${kind}`);
  const shown = qa('[role="tabpanel"]').filter((panel) => !panel.hidden);
  check(
    shown.length === 1 &&
      shown[0] === scene &&
      tab.getAttribute('aria-selected') === 'true' &&
      w.location.hash === tab.hash,
    `Kind ${kind} must be the only one on show, with its own address`,
  );
  return scene;
};

const checkMarksApart = (scene, check) => {
  const boxes = [...scene.querySelectorAll('[data-mark]:not([hidden])')].map((mark) =>
    mark.getBoundingClientRect(),
  );
  const near = (a, b) => Math.abs(a.x - b.x) < a.width && Math.abs(a.y - b.y) < a.height;
  check(
    boxes.every((box, index) => !boxes.slice(index + 1).some((other) => near(box, other))),
    `${scene.dataset.scene}: marks cover each other`,
  );
};

const checkKind = async (ctx, kind) => {
  const { w, d, until, check } = ctx;
  const scene = openKind(ctx, kind);
  check(scene.querySelector('.scene-request').textContent.length > 20, `${kind}: no request`);
  check(scene.querySelector('.scene-code .tok-num'), `${kind}: source must be highlighted`);
  check(
    /github\.com\/.+\/blob\/main\/.+\.ashfox$/u.test(scene.querySelector('.scene-file a').href),
    `${kind}: full source link mismatch`,
  );
  const view = scene.querySelector('.scene-view');
  const frame = view.getBoundingClientRect();
  check(frame.height >= 180 && frame.right <= w.innerWidth + 1, `${kind}: view too small or cut`);
  const image = view.querySelector('img');
  if (image) {
    image.scrollIntoView({ behavior: 'instant', block: 'center' });
    await until(() => image.complete && image.naturalWidth > 0, `${kind}: picture did not load`);
    check(
      image.alt === scene.querySelector('figcaption strong').textContent,
      `${kind}: picture must use the localized asset name`,
    );
  }
  const marks = [...scene.querySelectorAll('[data-mark]')].filter((mark) => !mark.hidden);
  check(marks.length >= 3, `${kind}: too few marks to compare source and picture`);
  checkMarksApart(scene, check);
  for (const mark of marks) {
    const line = d.getElementById(mark.getAttribute('aria-describedby'));
    const rect = mark.getBoundingClientRect();
    const box = view.getBoundingClientRect();
    check(
      scene.contains(line) &&
        line.dataset.lineMark === mark.textContent &&
        mark.getAttribute('aria-label').includes(line.dataset.line),
      `${kind}: mark ${mark.textContent} names no source line`,
    );
    check(
      rect.left >= box.left && rect.right <= box.right && rect.top >= box.top,
      `${kind}: mark ${mark.textContent} leaves the picture`,
    );
    mark.focus();
    check(line.classList.contains('is-active'), `${kind}: a focused mark must show its line`);
  }
  return scene;
};

const checkTabKeys = async ({ w, d, qa, until, check }) => {
  const tabs = qa('[role="tab"]');
  const press = (key) =>
    d.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true }));
  tabs[0].click();
  tabs[0].focus();
  for (const [key, index] of [
    ['ArrowLeft', 5],
    ['ArrowRight', 0],
    ['End', 5],
    ['Home', 0],
  ]) {
    press(key);
    check(
      d.activeElement === tabs[index] && !d.querySelector(tabs[index].hash).hidden,
      `${key} must move to kind ${index}`,
    );
  }
  check(tabs.filter((tab) => tab.tabIndex === 0).length === 1, 'Kinds must be one tab stop');
  w.location.hash = 'scene-sprite';
  await until(() => !d.querySelector('#scene-sprite').hidden, 'A plain address must open its kind');
};

const checkViewer = async (ctx) => {
  const { w, d, qa, until, check } = ctx;
  const missing = document.documentElement.dataset.missing === 'true';
  const parts = (scene) => ({
    toggle: scene.querySelector('[data-stage-toggle]'),
    progress: scene.querySelector('[data-stage-progress]'),
    image: scene.querySelector('.stage-3d img'),
  });
  const isStill = (scene) =>
    qa('canvas').length === 0 && w.getComputedStyle(parts(scene).image).display !== 'none';
  const model = openKind(ctx, 'model');
  const { toggle, progress } = parts(model);
  toggle.click();
  check(
    !progress.hidden && toggle.textContent === toggle.dataset.loading,
    'Loading must show progress and a way to cancel',
  );
  toggle.click();
  check(model.dataset.phase === 'idle' && progress.hidden, 'Cancel must bring the picture back');
  toggle.click();
  const settled = (scene, phase) => () => scene.dataset.phase === phase;
  if (missing) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await until(settled(model, 'failed'), 'A missing model must report the failure', 600);
      check(
        isStill(model) && toggle.textContent === toggle.dataset.failed,
        'A failure must keep the picture and offer a retry',
      );
      if (attempt === 0) toggle.click();
    }
  } else {
    await until(settled(model, 'ready'), 'Model did not open in 3D', 1200);
    const title = model.querySelector('figcaption strong').textContent;
    const suffix =
      d.documentElement.lang === 'ko' ? '인터랙티브 3D 미리 보기' : 'interactive 3D preview';
    check(
      model.querySelector('canvas').getAttribute('aria-label') === `${title} ${suffix}`,
      `Unexpected preview accessible name for ${title}`,
    );
    const play = model.querySelector('[data-stage-play]');
    const { playLabel, pauseLabel } = play.dataset;
    const reduced = w.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const labels = reduced ? [playLabel, pauseLabel] : [pauseLabel, playLabel];
    check(!play.hidden && play.textContent === labels[0], 'Motion must start unless it is reduced');
    play.click();
    check(play.textContent === labels[1], 'The motion button must switch playback');
  }
  // Leaving a kind and switching fast must never leave a second view behind.
  const vfx = openKind(ctx, 'vfx');
  parts(vfx).toggle.click();
  const structure = openKind(ctx, 'structure');
  check(vfx.dataset.phase === 'idle' && isStill(structure), 'Leaving a kind must close its view');
  parts(structure).toggle.click();
  await until(settled(structure, 'ready'), 'Structure did not open in 3D', 1200);
  check(qa('canvas').length === 1, 'Only one 3D view may be open');
  parts(structure).toggle.click();
  check(structure.dataset.phase === 'idle' && isStill(structure), 'Closing must free the view');
  const starts = threeRequests(ctx).filter((name) => name.includes('/viewer-'));
  check(starts.length === 1, `The viewer must start once, got ${starts.length}`);
};

const checkWorkbench = async (ctx) => {
  const { w, d, qa, until, check } = ctx;
  const order = qa('[data-scene]').map((scene) => scene.dataset.scene);
  check(order.join() === 'model,structure,world,vfx,sprite,sound', 'Kind order mismatch');
  for (const kind of order) await checkKind(ctx, kind);

  const structure = await checkKind(ctx, 'structure');
  for (const view of ['interior', 'exterior']) {
    const button = structure.querySelector(`[data-stage-section="${view}"]`);
    button.click();
    check(button.getAttribute('aria-pressed') === 'true', `${view} toggle did not press`);
    const image = structure.querySelector('.stage-3d img');
    await until(
      () => image.currentSrc.includes('interior') === (view === 'interior'),
      `${view} picture did not load`,
    );
    check(
      [...structure.querySelectorAll('[data-view]')].every(
        (mark) => mark.hidden === (mark.dataset.view !== view),
      ),
      `${view} must show its own marks`,
    );
    checkMarksApart(structure, check);
  }

  const sprite = (await checkKind(ctx, 'sprite')).querySelector('img');
  const catalog = await (await w.fetch('/media/catalog/catalog.json')).json();
  const entry = catalog.find((item) => item.outputHref === sprite.getAttribute('src'));
  check(sprite.alt === entry.name[d.documentElement.lang], 'Sprite must use its localized name');
  check(
    w.getComputedStyle(sprite).imageRendering ===
      (entry.meta.spriteFilter === 'nearest' ? 'pixelated' : 'auto'),
    'Sprite rendering must follow the exported filter',
  );

  // Frames are delivered by hand, so every frame the sound code still owns stays countable.
  const play = (await checkKind(ctx, 'sound')).querySelector('[data-stage-audio]');
  const { requestAnimationFrame, cancelAnimationFrame, Audio } = w;
  const frames = new Map();
  let id = 0;
  let audio;
  w.requestAnimationFrame = (callback) => (frames.set((id += 1), callback), id);
  w.cancelAnimationFrame = (handle) => frames.delete(handle);
  w.Audio = function (src) {
    return (audio = new Audio(src));
  };
  const next = (type) => new Promise((r) => audio.addEventListener(type, r, { once: true }));
  const expect = (playing, step) => {
    [...frames].forEach(([handle, callback]) => (frames.delete(handle), callback(0)));
    const label = play.dataset[playing ? 'pauseLabel' : 'playLabel'];
    const shown = `${play.getAttribute('aria-pressed')} ${play.textContent}`;
    check(
      frames.size === Number(playing) && shown === `${playing} ${label}`,
      `Sound ${step}: ${frames.size} pending frames, button ${shown}`,
    );
  };
  play.click();
  expect(true, 'start');
  await next('playing');
  check(audio.loop, 'The sound must loop');
  for (let turn = 1; turn <= 5; turn += 1) {
    play.click();
    play.click();
    expect(true, `toggle ${turn}`);
  }
  let late = 5;
  await new Promise((r) => audio.addEventListener('pause', () => (late -= 1) || r()));
  expect(true, 'late pause');
  play.click();
  expect(false, 'stop');
  await next('pause');
  await audio.play(); // Media keys reach the element without the button.
  expect(true, 'outside play');
  openKind(ctx, 'model');
  expect(false, 'left tab');
  openKind(ctx, 'sound');
  play.click();
  w.dispatchEvent(new w.PageTransitionEvent('pagehide'));
  expect(false, 'pagehide');
  audio.src = 'data:audio/wav;base64,AAAA';
  play.click();
  await audio.play().catch(() => {}); // Rejects after the play of the button.
  expect(false, 'rejected play');
  Object.assign(w, { requestAnimationFrame, cancelAnimationFrame, Audio });
};

const checkEngines = ({ d, q, qa, check }) => {
  check(q('h1').textContent === 'Assets as Code.', 'Landing H1 mismatch');
  const prefix = d.documentElement.lang === 'ko' ? '/ko' : '';
  const engines = qa('#engines a').map((link) => link.getAttribute('href'));
  check(
    engines.length > 0 && engines.every((href) => href.startsWith(`${prefix}/docs/guides/`)),
    'Every engine must link to its guide',
  );
};

const runLandingChecks = async (ctx) => {
  checkSetupLayout(ctx);
  await checkClipboardCopy(ctx);
  checkHeroViewportLayout(ctx);
  checkResponsiveTypography(ctx);
  await checkLanguageMenu(ctx);
  await checkStaysStill(ctx);
  await checkWorkbench(ctx);
  await checkTabKeys(ctx);
  await checkViewer(ctx);
  checkEngines(ctx);
  return 'passed: hero, setup copy, time of day, workbench, marks, 3D on request, sound, layout';
};

export const landingHarness = wrapHarness({
  src: '/',
  htmlAttrs: 'data-missing="false"',
  helpers: {
    ...landingLayoutHelpers,
    threeRequests,
    checkStaysStill,
    openKind,
    checkMarksApart,
    checkKind,
    checkTabKeys,
    checkViewer,
    checkWorkbench,
    checkEngines,
    runLandingChecks,
  },
  entry: 'runLandingChecks',
});
