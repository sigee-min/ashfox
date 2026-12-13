import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildLeaseBundle,
  installDomGlobals,
  makeFakeElement,
  makeMinimalGlb,
  recordListeners,
  repoRoot,
} from './leaseDom.mjs';
import { createStage3dController } from '../../apps/site/src/studio/stage/stage3d.js';
import { createHudState } from '../../apps/site/src/studio/stage/hud.js';
import { createViewerMounts } from './viewer/mounts.js';

const siteSrc = path.join(repoRoot, 'apps/site/src');
const readinessSource = await readFile(path.join(siteSrc, 'viewerReady.js'), 'utf8');
const landingSource = await readFile(path.join(siteSrc, 'landing.js'), 'utf8');
const entry = (id) => ({ domain: 'model', outputHref: `/media/${id}.glb`, meta: {} });

const installHandshake = (scriptPresent = true) => {
  const script = {};
  const scriptEvents = recordListeners(script);
  const docEvents = recordListeners(document);
  const winEvents = recordListeners(window);
  let timeout = null;
  const query = document.querySelector;
  document.querySelector = (selector) =>
    selector === 'script[src^="/static/viewer-"][src$=".js"]'
      ? scriptPresent
        ? script
        : null
      : query(selector);
  document.readyState = 'interactive';
  window.setTimeout = (fn) => {
    timeout = fn;
    return 1;
  };
  window.clearTimeout = () => {
    timeout = null;
  };
  new Function(readinessSource)();
  return {
    scriptEvents,
    winEvents,
    docEvents,
    expire: () => timeout(),
    assertClean: () => {
      assert.equal(timeout, null);
      assert.equal(scriptEvents.count('load'), 0);
      assert.equal(scriptEvents.count('error'), 0);
      assert.equal(winEvents.count('ashfox:viewer-ready'), 0);
      assert.equal(docEvents.count('DOMContentLoaded'), 0);
    },
  };
};

const withDom = async (run) => {
  const metrics = { getContext2d: 0, clearRects: 0, drawImages: 0 };
  const dom = installDomGlobals(metrics);
  try {
    await run(dom, (tag) => makeFakeElement(tag, metrics));
  } finally {
    dom.restore();
  }
};

const testReadiness = async (mode) =>
  withDom(async () => {
    const handshake = installHandshake(mode !== 'missing');
    const abort = new AbortController();
    const cancelled = window.ashfoxWhenViewer(abort.signal);
    const a = window.ashfoxWhenViewer();
    const b = window.ashfoxWhenViewer();
    abort.abort();
    // Cancellation affects only this waiter, including after a terminal result.
    // A missing script is terminal immediately, before this call can be cancelled.
    assert.equal((await cancelled).status, mode === 'missing' ? 'unavailable' : 'cancelled');
    assert.equal((await window.ashfoxWhenViewer(abort.signal)).status, 'cancelled');

    const api = {};
    if (mode === 'ready') {
      window.ashfoxViewer = api;
      handshake.winEvents.emit('ashfox:viewer-ready');
    } else if (mode === 'timeout') {
      handshake.expire();
    } else if (mode === 'document') {
      handshake.docEvents.emit('DOMContentLoaded');
    } else if (mode !== 'missing') {
      handshake.scriptEvents.emit(mode);
    }
    const first = await a;
    assert.equal(first.status, mode === 'ready' ? 'ready' : 'unavailable');
    if (mode === 'ready') assert.equal(first.viewer, api);
    assert.equal(await b, first);
    handshake.assertClean();
    window.ashfoxViewer = api;
    handshake.winEvents.emit('ashfox:viewer-ready');
    assert.equal(
      await window.ashfoxWhenViewer(),
      first,
      'late publication cannot reopen readiness',
    );
  });

const makeLandingHost = (el, id, posterSrc) => {
  const host = el('div');
  const poster = el('img');
  const label = el('span');
  const progress = el('span');
  const overlay = el('div');
  label.parentElement = overlay;
  label.dataset = { loading: 'loading', building: 'building' };
  overlay.setAttribute('aria-hidden', 'true');
  progress.style.setProperty = () => {};
  if (posterSrc) poster.setAttribute('src', '/poster.png');
  host.dataset = { stageModel: entry(id).outputHref, stageDomain: 'model' };
  const query = host.querySelector;
  host.querySelector = (selector) =>
    ({
      img: poster,
      '[data-scene-status]': label,
      '[data-scene-progress]': progress,
    })[selector] ?? query(selector);
  return { host, poster, label, overlay };
};

const setupLanding = (dom, el, copy, mobile) => {
  const main = el('main');
  main.classList = new Set();
  const stage = el('section');
  const hero = el('div');
  hero.dataset.worldSrc = '/media/hero.world.json';
  const hosts = [
    makeLandingHost(el, 'constructor', true),
    makeLandingHost(el, 'missing', false),
    makeLandingHost(el, 'good', false),
  ];
  document.body.dataset.siteCopy = JSON.stringify(copy);
  document.querySelector = (selector) =>
    ({
      'main.landing': main,
      '[data-stage]': stage,
      '[data-hero-world]': hero,
    })[selector] ?? null;
  document.querySelectorAll = (selector) =>
    selector === '[data-scene] [data-stage-model]' ? hosts.map(({ host }) => host) : [];
  window.location.search = '';
  window.matchMedia = (query) => ({ matches: query.includes('720px') ? mobile : true });
  window.IntersectionObserver = IntersectionObserver;
  window.setTimeout = (fn) => setTimeout(fn, 0);
  window.requestIdleCallback = (fn) => setTimeout(fn, 0);
  return { main, hosts, approach: () => dom.setIntersecting(stage, true) };
};

const startLanding = (fixture, approach = true) => {
  new Function('siteCopy', landingSource)(JSON.parse(document.body.dataset.siteCopy));
  assert.ok(fixture.main.classList.has('has-live'));
  if (approach) fixture.approach();
};

const assertFailedScene = ({ host, poster, label, overlay }, copy) => {
  assert.equal(host.dataset.phase, 'failed');
  assert.equal(host.dataset.ready, undefined);
  assert.equal(poster.hidden, false);
  assert.equal(label.textContent, copy.viewerUnavailable);
  assert.equal(label.getAttribute('role'), 'status');
  assert.equal(overlay.getAttribute('aria-hidden'), null);
};

const makeStudio = (el, copy) => {
  const els = Object.fromEntries(
    ['stage3d', 'host3d', 'loadingEl', 'progressBarEl'].map((key) => [key, el('div')]),
  );
  const stage = createStage3dController(
    els,
    createHudState(),
    () => {},
    () => null,
    copy,
  );
  return { els, stage };
};

const assertFailedStudio = ({ els, stage }, copy) => {
  assert.equal(stage.state.ready, false);
  assert.equal(stage.state.controller, null);
  assert.equal(els.loadingEl.hidden, true);
  assert.equal(els.host3d.hidden, true);
  const [status] = els.stage3d.children;
  assert.equal(status.hidden, false);
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(status.textContent, copy.viewerUnavailable);
};

const waitForQueue = async (hosts) => {
  for (let i = 0; i < 1000; i += 1) {
    if (hosts.every(({ host }) => ['ready', 'failed'].includes(host.dataset.phase))) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail('Landing queue did not reach terminal states');
};

const testBundleFailure = (copy, mobile, mode) =>
  withDom(async (dom, el) => {
    const fixture = setupLanding(dom, el, copy, mobile);
    if (mode === 'incomplete') window.ashfoxViewer = {};
    const handshake = installHandshake(mode !== 'missing');
    const studio = makeStudio(el, copy);
    startLanding(fixture, !mobile);
    const stale = studio.stage.load(entry('stale'));
    const current = studio.stage.load(entry('current'));
    await stale;
    if (mode === 'error' || mode === 'timeout') {
      assert.equal(
        studio.els.loadingEl.hidden,
        false,
        'cancelled selection cannot clear new loading',
      );
      if (mode === 'error') handshake.scriptEvents.emit('error');
      else handshake.expire();
    }
    await current;
    await waitForQueue(fixture.hosts);
    for (const host of fixture.hosts) assertFailedScene(host, copy);
    assertFailedStudio(studio, copy);
    assert.ok(fixture.hosts[0].poster.getAttribute('src'), 'prebuilt poster is retained');
    assert.equal(fixture.hosts[1].poster.getAttribute('src'), null);
    handshake.assertClean();
  });

const testStaleMountRejection = (copy) =>
  withDom(async (_dom, el) => {
    const staleMount = Promise.withResolvers();
    const currentMount = Promise.withResolvers();
    window.ashfoxViewer = {
      mount: (_host, src) =>
        src === entry('stale').outputHref ? staleMount.promise : currentMount.promise,
    };
    installHandshake();
    const studio = makeStudio(el, copy);
    const stale = studio.stage.load(entry('stale'));
    await Promise.resolve();
    const current = studio.stage.load(entry('current'));
    await Promise.resolve();
    staleMount.reject(Error('obsolete renderer rejected'));
    await stale;
    assert.equal(studio.els.loadingEl.hidden, false);
    assert.equal(studio.els.host3d.hidden, false);
    assert.equal(studio.els.stage3d.children.length, 0);
    const controller = { setSpeed() {} };
    currentMount.resolve(controller);
    await current;
    assert.equal(studio.stage.state.controller, controller);
    assert.equal(studio.els.loadingEl.hidden, true);
  });

const testMountReplacementFailure = async () => {
  const originalHost = {};
  const brokenHost = {};
  const mounts = createViewerMounts((host) => {
    if (host === brokenHost) throw Error('renderer rejected');
    return {
      host,
      load: async () => ({}),
      dispose() {
        this.disposed = true;
      },
    };
  });
  const original = await mounts.mount(originalHost, 'first.glb');
  await assert.rejects(mounts.mount(brokenHost, 'broken.glb'), /renderer rejected/);
  assert.equal(original.disposed, true);
  assert.equal(mounts.active, null);
  const recovered = await mounts.mount(originalHost, 'recovered.glb');
  assert.notEqual(recovered, original);
  assert.equal(mounts.active, recovered);
};

const verifyRendererAtomicity = ({ THREE, createViewportHost, getActiveWebGlContextCount }, el) => {
  const renderer = new THREE.WebGLRenderer();
  let disposed = false;
  renderer.setPixelRatio = () => {
    throw Error('renderer configuration rejected');
  };
  renderer.dispose = () => {
    disposed = true;
  };
  assert.throws(
    () => createViewportHost(el('div'), { createRenderer: () => renderer }),
    /rejected/,
  );
  assert.equal(disposed, true);
  assert.equal(getActiveWebGlContextCount(), 0, 'failed renderer must not be published');
};

const rejectRendererConstruction = (count) => {
  const create = document.createElement;
  document.createElement = (tag) => {
    if (tag === 'canvas' && count > 0) {
      count -= 1;
      throw Error('WebGLRenderer constructor rejected');
    }
    return create(tag);
  };
};

const testRendererFailure = (tempDir, copy, mobile, permanent = false) =>
  withDom(async (dom, el) => {
    const bundle = await buildLeaseBundle(await mkdtemp(path.join(tempDir, 'failure-')));
    verifyRendererAtomicity(bundle, el);
    const fixture = setupLanding(dom, el, copy, mobile);
    installHandshake();
    window.setTimeout = (fn) => setTimeout(fn, 0);
    // Studio and the first landing job fail independently. Desktop also attempts the backdrop.
    rejectRendererConstruction(permanent ? Infinity : mobile ? 2 : 3);
    const studio = makeStudio(el, copy);
    await studio.stage.load(entry('studio-constructor'));
    assertFailedStudio(studio, copy);

    globalThis.fetch = async (url) =>
      url === entry('missing').outputHref
        ? new Response(null, { status: 404 })
        : new Response(makeMinimalGlb(true));
    startLanding(fixture);
    await waitForQueue(fixture.hosts);
    assertFailedScene(fixture.hosts[0], copy);
    assertFailedScene(fixture.hosts[1], copy);
    if (permanent) {
      assertFailedScene(fixture.hosts[2], copy);
      assert.equal(bundle.getActiveWebGlContextCount(), 0);
      return;
    }
    assert.equal(
      fixture.hosts[1].host.querySelector('canvas'),
      null,
      'failed assets release their viewport',
    );
    assert.equal(fixture.hosts[2].host.dataset.phase, 'ready', 'independent job still loads');
    assert.equal(fixture.hosts[2].host.dataset.ready, 'true');
    await studio.stage.load(entry('studio-good'));
    assert.equal(studio.stage.state.ready, true);
    assert.equal(studio.els.loadingEl.hidden, true);
    assert.equal(studio.els.stage3d.children[0].hidden, true);
    assert.equal(studio.els.host3d.hidden, false);
    studio.stage.state.controller.dispose();
  });

export const testViewerStartupFailures = async (tempDir) => {
  await testMountReplacementFailure();
  for (const mode of ['ready', 'missing', 'error', 'load', 'document', 'timeout']) {
    await testReadiness(mode);
  }
  for (const lang of ['en', 'ko']) {
    const copy = JSON.parse(await readFile(path.join(siteSrc, 'messages', `${lang}.json`), 'utf8'));
    await testStaleMountRejection(copy);
    for (const mobile of [false, true]) {
      for (const mode of ['error', 'missing', 'timeout', 'incomplete']) {
        await testBundleFailure(copy, mobile, mode);
      }
      await testRendererFailure(tempDir, copy, mobile);
      await testRendererFailure(tempDir, copy, mobile, true);
    }
  }
};
