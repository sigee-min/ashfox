import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  computeWorldFrustumPlanes,
  createAshfoxRuntime,
  createAshfoxWorldPost,
} from './packages/library/sdk/three/adapters/v185/index.ts';
import { attachMeshoptDecoder } from './packages/render-core/src/meshoptDecoder.ts';

interface SceneSpec {
  id: string;
  manifest: string;
  quality: 'balanced' | 'high';
  cam: [number, number, number];
  target: [number, number, number];
  fov: number;
  stage?: string;
  weather?: string;
  times: number[];
  crop: [number, number, number, number];
}

const SCENES: SceneSpec[] = [
  {
    id: 'lantern_harbor_water_fog',
    manifest: '/worlds/lantern_harbor/lantern_harbor.world.json',
    quality: 'balanced',
    cam: [37.33, 34.53, -21.73],
    target: [27, 20.5, 23],
    fov: 46,
    times: [0, 1.25],
    crop: [110, 80, 500, 240],
  },
  {
    id: 'floating_orchard_canopy_wind',
    manifest: '/worlds/floating_orchard/floating_orchard.world.json',
    quality: 'balanced',
    cam: [-55.61, 52.73, -10.84],
    target: [0, 28.5, 2],
    fov: 46,
    weather: 'rain',
    times: [0, 0.75, 1.5],
    crop: [140, 100, 440, 240],
  },
  {
    id: 'monsoon_canal_foliage_water',
    manifest: '/worlds/monsoon_canal/monsoon_canal.world.json',
    quality: 'balanced',
    cam: [-9, 20.53, 23.73],
    target: [-13, 6.5, -22],
    fov: 46,
    times: [0, 1.0],
    crop: [140, 100, 440, 240],
  },
];

async function runAll() {
  const results: unknown[] = [];
  const w = 720, h = 432;
  const loader = new GLTFLoader();
  await attachMeshoptDecoder(loader);

  const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true, antialias: true });
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.setPixelRatio(1);
  renderer.setSize(w, h, false);
  renderer.info.autoReset = false;

  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  const glVersion = gl.getParameter(gl.VERSION);

  const cropCanvas = document.createElement('canvas');
  const cropCtx = cropCanvas.getContext('2d')!;

  for (const spec of SCENES) {
    const scene = new THREE.Scene();
    const runtime = createAshfoxRuntime({
      scene,
      renderer,
      quality: spec.quality,
      loader,
      fetchFn: fetch,
    });
    const post = createAshfoxWorldPost(renderer, scene, { quality: spec.quality });
    post.setSize(w, h);
    post.setEnabled(true);
    const world = await runtime.loadWorld(spec.manifest, {
      quality: spec.quality,
      enableAtmosphere: false,
      enablePost: false,
      streamSidecars: true,
    });
    await Promise.all(world.manifest.chunks.map((c) => world.loadChunk(c.cx, c.cz)));
    const { near, far } = computeWorldFrustumPlanes(world.root);
    const cam = new THREE.PerspectiveCamera(spec.fov, w / h, near, far);
    cam.position.fromArray(spec.cam);
    cam.lookAt(...spec.target);
    cam.updateMatrixWorld(true);
    world.attachAtmosphere(renderer, cam);
    if (spec.stage) world.setTimeStage(spec.stage);
    if (spec.weather) world.setWeather(spec.weather);

    // Warmup frame
    world.update(0, cam);
    if (!post.render(cam, 0)) renderer.render(scene, cam);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));

    const frames: unknown[] = [];
    let prevT = 0;
    for (let i = 0; i < spec.times.length; i++) {
      const t = spec.times[i]!;
      const dt = i === 0 ? 0 : t - prevT;
      prevT = t;
      world.update(dt, cam);
      renderer.info.reset();
      const t0 = performance.now();
      if (!post.render(cam, 0)) renderer.render(scene, cam);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      const ms = performance.now() - t0;
      const calls = renderer.info.render.calls;
      const err = gl.getError();
      const fullPng = renderer.domElement.toDataURL('image/png').split(',')[1]!;

      const [cx, cy, cw, ch] = spec.crop;
      cropCanvas.width = cw;
      cropCanvas.height = ch;
      cropCtx.clearRect(0, 0, cw, ch);
      cropCtx.drawImage(renderer.domElement, cx, cy, cw, ch, 0, 0, cw, ch);
      const cropPng = cropCanvas.toDataURL('image/png').split(',')[1]!;

      await fetch(`/save?name=${encodeURIComponent(`${spec.id}_t${t}.png`)}`, {
        method: 'POST',
        body: fullPng,
      });
      await fetch(`/save?name=${encodeURIComponent(`${spec.id}_t${t}_crop.png`)}`, {
        method: 'POST',
        body: cropPng,
      });
      frames.push({ t, ms: Number(ms.toFixed(2)), calls, glError: err });
    }
    results.push({
      id: spec.id,
      quality: spec.quality,
      stage: world.activeTimeStage,
      weather: world.activeWeather,
      chunks: world.manifest.chunks.length,
      cam: spec.cam,
      target: spec.target,
      fov: spec.fov,
      crop: spec.crop,
      frames,
    });
    post.dispose();
    world.dispose();
    runtime.dispose();
  }
  renderer.dispose();
  await fetch('/done', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ glRenderer, glVersion, results }),
  });
}

runAll().catch(async (err) => {
  await fetch('/error', { method: 'POST', body: String(err?.stack || err) });
});
