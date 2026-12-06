import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));
const threeEntry = require.resolve('three');

const makeFakeElement = (tag, metrics) => {
  const children = [];
  const attrs = new Map();
  const listeners = new Map();
  const style = {};
  const ctx2d = {
    clearRect: () => {
      metrics.clearRects += 1;
    },
    drawImage: () => {
      metrics.drawImages += 1;
    },
    createRadialGradient: () => ({ addColorStop: () => {} }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
    fillRect: () => {},
  };
  const el = {
    tagName: tag.toUpperCase(),
    style,
    dataset: {},
    clientWidth: 640,
    clientHeight: 480,
    width: 0,
    height: 0,
    hidden: false,
    isConnected: true,
    parentNode: null,
    get ownerDocument() {
      return globalThis.document;
    },
    getRootNode: () => globalThis.document,
    get children() {
      return children;
    },
    append(child) {
      if (child.parentNode && child.parentNode !== el) child.remove();
      if (!children.includes(child)) children.push(child);
      child.parentNode = el;
    },
    prepend(child) {
      if (child.parentNode && child.parentNode !== el) child.remove();
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      children.unshift(child);
      child.parentNode = el;
    },
    remove() {
      if (!el.parentNode) return;
      const list = el.parentNode.children;
      const idx = list.indexOf(el);
      if (idx >= 0) list.splice(idx, 1);
      el.parentNode = null;
    },
    querySelector: (sel) =>
      sel === 'canvas' ? children.find((c) => c.tagName === 'CANVAS') || null : null,
    querySelectorAll: (sel) =>
      sel === 'canvas' ? children.filter((c) => c.tagName === 'CANVAS') : [],
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (t, fn) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
    removeEventListener: (t, fn) => {
      const arr = listeners.get(t);
      if (arr)
        listeners.set(
          t,
          arr.filter((item) => item !== fn),
        );
    },
    dispatchEvent: () => true,
    getContext: (kind) => (kind === '2d' ? ((metrics.getContext2d += 1), ctx2d) : null),
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      width: el.clientWidth,
      height: el.clientHeight,
    }),
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
  };
  return el;
};

const installDomGlobals = (metrics) => {
  const prev = {
    window: globalThis.window,
    self: globalThis.self,
    document: globalThis.document,
    matchMedia: globalThis.matchMedia,
    ResizeObserver: globalThis.ResizeObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ProgressEvent: globalThis.ProgressEvent,
    fetch: globalThis.fetch,
  };
  const intersectionByEl = new Map();
  const doc = {
    hidden: false,
    fullscreenElement: null,
    body: { dataset: { siteCopy: '{}' } },
    createElement: (tag) => makeFakeElement(tag, metrics),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const win = {
    document: doc,
    devicePixelRatio: 2,
    location: { href: 'https://example.test/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };
  globalThis.window = win;
  globalThis.self ??= globalThis;
  globalThis.document = doc;
  globalThis.matchMedia = win.matchMedia;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver = class {
    constructor(cb) {
      this.cb = cb;
    }
    observe(target) {
      intersectionByEl.set(target, this.cb);
    }
    disconnect() {}
  };
  const rafTimers = new Set();
  globalThis.requestAnimationFrame = (cb) => {
    const id = setTimeout(() => {
      rafTimers.delete(id);
      cb(performance.now());
    }, 1);
    rafTimers.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafTimers.delete(id);
    clearTimeout(id);
  };
  globalThis.ProgressEvent ??= class extends Event {
    constructor(type, init) {
      super(type);
      Object.assign(this, init);
    }
  };
  const setIntersecting = (el, isIntersecting) => {
    intersectionByEl.get(el)?.([{ target: el, isIntersecting }]);
  };
  const restore = () => {
    for (const id of rafTimers) clearTimeout(id);
    rafTimers.clear();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
  return { doc, setIntersecting, restore };
};

const buildLeaseBundle = async (tempDir) => {
  const outfile = path.join(tempDir, 'lease-harness.bundle.mjs');
  const threeProxyPlugin = {
    name: 'three-test-proxy',
    setup(build) {
      build.onResolve({ filter: /^three$/ }, (args) => {
        if (args.importer === '<virtual-three>') return { path: threeEntry };
        return { path: '<virtual-three>', namespace: 'three-proxy' };
      });
      build.onLoad({ filter: /.*/, namespace: 'three-proxy' }, () => ({
        contents: `
          export * from 'three';
          import * as RealThree from 'three';
          export const metrics = (globalThis.__ashfoxLeaseTestMetrics ??= {
            pmremCount: 0,
            pmremFromSceneCount: 0,
            pmremDisposeCount: 0,
          });
          export class WebGLRenderer {
            constructor() {
              this.domElement = document.createElement('canvas');
              this.shadowMap = { enabled: false, autoUpdate: true, needsUpdate: false, type: RealThree.PCFShadowMap };
              this.toneMapping = RealThree.NoToneMapping;
              this.toneMappingExposure = 1;
              this.outputColorSpace = RealThree.SRGBColorSpace;
              this.localClippingEnabled = false;
              this.capabilities = { isWebGL2: false };
              this._dpr = 1;
              this._size = { w: 300, h: 150 };
            }
            getContext() { return { RENDERER: 0x1f01, getParameter: () => 'Apple GPU', getExtension: () => null }; }
            getPixelRatio() { return this._dpr; }
            setPixelRatio(v) { this._dpr = v; }
            setSize(w, h) { this._size = { w, h }; this.domElement.width = Math.round(w * this._dpr); this.domElement.height = Math.round(h * this._dpr); }
            getSize(v) { return v.set(this._size.w, this._size.h); }
            getClearColor(t) { return t.set(0); }
            getClearAlpha() { return 1; }
            setClearColor() {}
            setClearAlpha() {}
            getRenderTarget() { return null; }
            setRenderTarget() {}
            getDrawingBufferSize(v) { return v.set(Math.round(this._size.w * this._dpr), Math.round(this._size.h * this._dpr)); }
            getActiveCubeFace() { return 0; }
            getActiveMipmapLevel() { return 0; }
            setViewport() {}
            setScissorTest() {}
            clear() {}
            clearDepth() {}
            initTexture() {}
            render() {}
            dispose() {}
          }
          export class PMREMGenerator {
            constructor() { metrics.pmremCount += 1; }
            fromScene() { metrics.pmremFromSceneCount += 1; return { texture: new RealThree.Texture(), dispose: () => {} }; }
            dispose() { metrics.pmremDisposeCount += 1; }
          }
        `,
        resolveDir: repoRoot,
        loader: 'js',
      }));
    },
  };
  await build({
    stdin: {
      contents: `
        import * as THREE from 'three';
        export { THREE };
        export {
          createViewportHost,
          getActiveWebGlContextCount,
        } from ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer/viewportHost.js'))};
        export { createStudioIbl } from ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer/ibl.js'))};
        export {
          applyStudioEnvironment,
          resetStudioEnvironmentCache,
        } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/viewportEnvironment.ts'))};
        import ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer.js'))};
      `,
      resolveDir: repoRoot,
      loader: 'js',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    absWorkingDir: repoRoot,
    loader: SDK_TEXT_LOADERS,
    plugins: [threeProxyPlugin],
  });
  return import(pathToFileURL(outfile).href);
};

const makeMinimalGlb = (withMesh = false) => {
  const bin = withMesh ? Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer) : null;
  const doc = withMesh
    ? {
        asset: { version: '2.0' },
        buffers: [{ byteLength: bin.length }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.length }],
        accessors: [
          {
            bufferView: 0,
            componentType: 5126,
            count: 3,
            type: 'VEC3',
            min: [0, 0, 0],
            max: [1, 1, 0],
          },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        nodes: [{ mesh: 0 }],
        scenes: [{ nodes: [0] }],
        scene: 0,
      }
    : { asset: { version: '2.0' }, scenes: [{ nodes: [] }], scene: 0 };
  const json = Buffer.from(JSON.stringify(doc));
  const jPad = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const bChunkLen = bin ? 8 + bin.length : 0;
  const out = Buffer.alloc(12 + 8 + jPad.length + bChunkLen);
  Buffer.from('glTF', 'ascii').copy(out, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jPad.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jPad.copy(out, 20);
  if (bin) {
    const off = 20 + jPad.length;
    out.writeUInt32LE(bin.length, off);
    out.writeUInt32LE(0x004e4942, off + 4);
    bin.copy(out, off + 8);
  }
  return out;
};

export const runViewerLeaseTests = async () => {
  const metrics = { getContext2d: 0, clearRects: 0, drawImages: 0 };
  const dom = installDomGlobals(metrics);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-lease-test-'));
  try {
    const mod = await buildLeaseBundle(tempDir);
    const {
      THREE,
      createViewportHost,
      getActiveWebGlContextCount,
      createStudioIbl,
      applyStudioEnvironment,
      resetStudioEnvironmentCache,
    } = mod;
    const pmremMetrics = globalThis.__ashfoxLeaseTestMetrics;

    // 1. Single active entry mounts renderer.domElement directly with ZERO 2d drawImage copies
    const hostA = makeFakeElement('div', metrics);
    const vpA = createViewportHost(hostA, { ariaLabel: 'Primary' });
    const sharedDom = vpA.renderer.domElement;
    assert.equal(getActiveWebGlContextCount(), 1);
    assert.equal(sharedDom.parentNode, hostA);
    assert.deepEqual(
      [sharedDom.style.width, sharedDom.style.height, sharedDom.style.display],
      ['100%', '100%', 'block'],
    );
    for (let i = 0; i < 5; i += 1) vpA.renderNow(0.016);
    assert.equal(metrics.getContext2d, 0, 'single active entry must not create 2d context');
    assert.equal(metrics.drawImages, 0, 'single active entry must do zero drawImage copies');

    // 2. Second concurrent visible entry leases renderer via fallback snapshot and restores cleanly
    const hostB = makeFakeElement('div', metrics);
    const vpB = createViewportHost(hostB, { ariaLabel: 'Secondary' });
    vpB.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostB, 'second visible entry leases renderer.domElement');
    assert.equal(hostA.children.length, 1, 'previous visible entry gets fallback snapshot canvas');
    assert.notEqual(hostA.children[0], sharedDom);
    assert.ok(metrics.drawImages >= 1, 'handoff materializes fallback snapshot');
    vpB.dispose();
    const drawImagesBeforeRestore = metrics.drawImages;
    vpA.renderNow(0.016);
    vpA.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostA);
    assert.equal(hostA.children.length, 1);
    assert.equal(metrics.drawImages, drawImagesBeforeRestore);

    // 2b. Backdrop + primary interactive entry: interactive holds direct mount with zero per-frame drawImage
    const hostHero = makeFakeElement('div', metrics);
    const vpHero = createViewportHost(hostHero, {
      isBackdrop: true,
      prepend: true,
      ariaHidden: true,
    });
    vpHero.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostHero);
    const prevDraws = metrics.drawImages;
    vpA.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostA);
    assert.equal(metrics.drawImages, prevDraws);
    for (let i = 0; i < 4; i += 1) vpA.renderNow(0.016);
    assert.equal(metrics.drawImages, prevDraws);
    dom.setIntersecting(hostA, false);
    vpHero.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostHero);
    assert.equal(metrics.drawImages, prevDraws);
    vpHero.dispose();
    vpA.dispose();

    // 3. Lazy domain-scoped Studio IBL + single PMREMGenerator reuse per renderer
    pmremMetrics.pmremCount = 0;
    pmremMetrics.pmremFromSceneCount = 0;
    const iblRenderer = new THREE.WebGLRenderer();
    const iblScene = new THREE.Scene();
    const ibl = createStudioIbl(iblRenderer, iblScene);
    assert.equal(pmremMetrics.pmremCount, 0, 'createStudioIbl must not bake eagerly');
    ibl.syncDomain('world');
    assert.equal(pmremMetrics.pmremCount, 0, 'world domain must never bake studio IBL');
    assert.equal(iblScene.environment, null);
    ibl.syncDomain('model');
    assert.equal(pmremMetrics.pmremCount, 1, 'model domain lazily allocates 1 PMREMGenerator');
    assert.equal(pmremMetrics.pmremFromSceneCount, 1);
    ibl.syncDomain('structure');
    assert.equal(
      pmremMetrics.pmremFromSceneCount,
      1,
      'reuses baked envRT across non-world domains',
    );
    applyStudioEnvironment(iblRenderer, new THREE.Scene());
    assert.equal(pmremMetrics.pmremCount, 1, 'WeakMap reuses single PMREMGenerator per renderer');
    assert.equal(pmremMetrics.pmremFromSceneCount, 2);
    ibl.dispose();
    resetStudioEnvironmentCache(iblRenderer);

    // 4. Viewer mount: world DPR capped at 1.5, zero studio IBL on world, zero stationary dataset thrash
    pmremMetrics.pmremCount = 0;
    pmremMetrics.pmremFromSceneCount = 0;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.endsWith('test.world.json')) {
        return new Response(JSON.stringify({ id: 'test', size: 64, chunks: [{ cx: 0, cz: 0 }] }), {
          status: 200,
        });
      }
      if (s.endsWith('fox.glb')) return new Response(makeMinimalGlb(true), { status: 200 });
      if (s.endsWith('.glb')) return new Response(makeMinimalGlb(false), { status: 200 });
      return new Response(new Uint8Array(0), { status: 200 });
    };
    const studioHost = makeFakeElement('div', metrics);
    const datasetWrites = [];
    studioHost.dataset = new Proxy(
      {},
      {
        set: (t, p, v) => (datasetWrites.push(String(p)), (t[p] = v), true),
        deleteProperty: (t, p) => (delete t[p], true),
      },
    );
    let lastErr = null;
    const mountUrl = (host, url, domain) =>
      globalThis.window.ashfoxViewer.mount(host, url, {
        domain,
        autoRotate: false,
        onState: (s) => s?.error && (lastErr = s.error),
      });
    const ctrl = await mountUrl(studioHost, 'https://cdn.example/models/fox.glb', 'model');
    assert.ok(ctrl, `model mount succeeds (error=${lastErr})`);
    assert.equal(vpA.renderer.getPixelRatio(), 2);
    assert.equal(pmremMetrics.pmremCount, 1);
    datasetWrites.length = 0;
    for (let i = 0; i < 4; i += 1) ctrl.setView('iso');
    assert.deepEqual(datasetWrites, []);
    assert.ok(ctrl.getState().renderedFrames >= 4);

    const worldState = await ctrl.load('https://cdn.example/worlds/test/test.world.json', {
      domain: 'world',
    });
    assert.ok(worldState, `world load succeeds (error=${lastErr})`);
    assert.equal(vpA.renderer.getPixelRatio(), 1.5);
    ctrl.dispose();

    // 5. Mounting world first never triggers Studio IBL bake
    pmremMetrics.pmremCount = 0;
    pmremMetrics.pmremFromSceneCount = 0;
    const worldHost = makeFakeElement('div', metrics);
    const worldCtrl = await mountUrl(
      worldHost,
      'https://cdn.example/worlds/test/test.world.json',
      'world',
    );
    assert.ok(worldCtrl, `world-first mount succeeds (error=${lastErr})`);
    assert.equal(vpA.renderer.getPixelRatio(), 1.5);
    assert.equal(pmremMetrics.pmremFromSceneCount, 1);
    worldCtrl.dispose();
  } finally {
    delete globalThis.__ashfoxLeaseTestMetrics;
    dom.restore();
    await rm(tempDir, { recursive: true, force: true });
  }
};
