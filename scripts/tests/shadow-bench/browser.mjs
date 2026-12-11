import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import { createAshfoxRuntime } from '../../../library/sdk/three/adapters/v185';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const percentile = (values, p) =>
  [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
const stats = (values) => ({
  p50: percentile(values, 0.5),
  p95: percentile(values, 0.95),
  max: Math.max(...values),
});
const counters = (renderer) => ({
  programs: renderer.info.programs.length,
  geometries: renderer.info.memory.geometries,
  textures: renderer.info.memory.textures,
});
const delta = (before, after) =>
  Object.fromEntries(Object.keys(before).map((key) => [key, after[key] - before[key]]));

// An actual GPU command on a preallocated scratch attachment, with no visible
// output. A bare begin/end timer query is not a GPU pass.
function createFrameHead(renderer) {
  const scratch = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
  const submit = () => {
    const target = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace();
    const mip = renderer.getActiveMipmapLevel();
    try {
      renderer.setRenderTarget(scratch);
      renderer.clear(true, false, false);
    } finally {
      renderer.setRenderTarget(target, face, mip);
    }
  };
  submit();
  return { submit, dispose: () => scratch.dispose() };
}

function createProbe(renderer, scene, gl, ext, whole) {
  const head = createFrameHead(renderer);
  let samples;
  let active;
  let nativeCounts;
  let dirtyFaces;
  let pendingDirtyFaces;
  let seenHead = false;
  let creates = 0;
  const createProgram = gl.createProgram.bind(gl);
  gl.createProgram = () => {
    creates++;
    return createProgram();
  };
  const draw = renderer.renderBufferDirect.bind(renderer);
  renderer.renderBufferDirect = (...args) => {
    if (active) active.casters.add(args[4].id);
    return draw(...args);
  };
  function timed(label, submit) {
    if (active || gl.getQuery(ext.TIME_ELAPSED_EXT, gl.CURRENT_QUERY) !== null)
      throw Error('Overlapping timer query: ' + label);
    const query = gl.createQuery();
    const start = renderer.info.render.calls;
    const before = counters(renderer);
    const createdBefore = creates;
    const casters = new Set();
    active = { label, casters };
    gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    try {
      return submit();
    } finally {
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      active = undefined;
      samples.push({
        query,
        label,
        casters: casters.size,
        draws: renderer.info.render.calls - start,
        delta: delta(before, counters(renderer)),
        programsCreated: creates - createdBefore,
      });
    }
  }
  function frameHead() {
    if (!seenHead) {
      seenHead = true;
      timed('frame head', head.submit);
    }
  }
  function pointLabel(light) {
    const pointLights = [];
    scene.traverseVisible((o) => {
      if (o.isPointLight && o.castShadow) pointLights.push(o);
    });
    const index = pointLights.indexOf(light);
    if (index < 0) throw Error('Untracked point shadow light');
    return 'point' + index;
  }
  globalThis.benchDirtyMasks = (masks) => {
    if (!samples) return;
    for (const { light, mask } of masks) {
      if (mask) pendingDirtyFaces.push({ light: pointLabel(light), mask });
    }
  };
  globalThis.benchPointFace = (light, face, submit) => {
    if (!samples) return submit();
    const label = pointLabel(light);
    if (face !== null) dirtyFaces.push({ light: label, face });
    frameHead();
    return timed(label, submit);
  };
  const original = renderer.shadowMap.render.bind(renderer.shadowMap);
  renderer.shadowMap.render = (lights, s, c) => {
    const shadow = renderer.shadowMap;
    if (active?.label.startsWith('point') && (shadow.autoUpdate || shadow.needsUpdate))
      throw Error('Point-face native shadow update not suppressed');
    if (!samples || !shadow.enabled || (!shadow.autoUpdate && !shadow.needsUpdate))
      return original(lights, s, c);
    const due = (l) => l.shadow && (l.shadow.autoUpdate || l.shadow.needsUpdate);
    if (!lights.some(due)) return original(lights, s, c);
    const indexed = lights.map((light, i) => ({
      light,
      label: light.isPointLight
        ? 'point' + lights.slice(0, i).filter((l) => l.isPointLight).length
        : 'CSM' + lights.slice(0, i).filter((l) => !l.isPointLight).length,
    }));
    for (const { light, label } of indexed) {
      if (due(light) && light.isDirectionalLight)
        nativeCounts[label] = (nativeCounts[label] ?? 0) + 1;
    }
    frameHead();
    if (whole) return timed('native shadows', () => original(lights, s, c));
    for (const { light, label } of indexed) {
      if (due(light)) timed(label, () => original([light], s, c));
    }
  };
  return {
    begin() {
      samples = [];
      nativeCounts = {};
      dirtyFaces = [];
      pendingDirtyFaces = [];
      seenHead = false;
    },
    async end(requireOne = true) {
      if (active || gl.getQuery(ext.TIME_ELAPSED_EXT, gl.CURRENT_QUERY) !== null)
        throw Error('Timer left open');
      if (
        requireOne &&
        (nativeCounts.CSM0 !== 1 || Object.values(nativeCounts).some((n) => n !== 1))
      )
        throw Error('Unexpected cascade count: ' + JSON.stringify(nativeCounts));
      if (!seenHead) throw Error('Missing frame head');
      const frame = samples;
      samples = undefined;
      gl.flush();
      const start = performance.now();
      while (!frame.every(({ query }) => gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE))) {
        if (performance.now() - start > 30000) throw Error('GPU timer query timeout');
        await delay(2);
      }
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
      const perPass = {};
      for (const { query, label, ...sample } of frame) {
        const pass = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
        gl.deleteQuery(query);
        const row = (perPass[label] ??= {
          ms: 0,
          draws: 0,
          casters: 0,
          programsCreated: 0,
          delta: { programs: 0, geometries: 0, textures: 0 },
        });
        row.ms += pass;
        row.draws += sample.draws;
        row.casters += sample.casters;
        row.programsCreated += sample.programsCreated;
        for (const key of Object.keys(sample.delta)) row.delta[key] += sample.delta[key];
      }
      const error = gl.getError();
      if (error) throw Error('WebGL error ' + error);
      if (disjoint) return undefined;
      const shadowMs = Object.entries(perPass)
        .filter(([label]) => label !== 'frame head')
        .reduce((sum, [, row]) => sum + row.ms, 0);
      return {
        perPass,
        nativeCounts,
        dirtyFaces,
        pendingDirtyFaces,
        shadowMs,
        totalMs: shadowMs + perPass['frame head'].ms,
      };
    },
    get programsCreated() {
      return creates;
    },
    dispose() {
      delete globalThis.benchPointFace;
      delete globalThis.benchDirtyMasks;
      head.dispose();
    },
  };
}

async function runWorld(id, stage, whole) {
  const width = 1920;
  const height = 1080;
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.info.autoReset = false;
  const gl = renderer.getContext();
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
  if (!ext || !gpu || /SwiftShader|llvmpipe/i.test(gpu))
    throw Error('Hardware GPU timer query required: ' + gpu);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(46, width / height, 0.25, 1000);
  const url = new URL(id + '/' + id + '.world.json', location.href).href;
  const manifest = await fetch(url).then((r) => r.json());
  const pos = new THREE.Vector3(...manifest.cameraSpawn.position);
  const target = new THREE.Vector3(...manifest.cameraSpawn.target);
  camera.position.copy(pos);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  const loader = new GLTFLoader();
  loader.register((parser) => {
    parser.textureLoader = new THREE.TextureLoader(parser.options.manager);
    return { name: 'benchmark_textures' };
  });
  const runtime = createAshfoxRuntime({ scene, renderer, camera, loader, quality: 'high' });
  let world;
  let probe;
  try {
    world = await runtime.loadWorld(url, { streamSidecars: false });
    const chunks = await world.streamAround(camera, 152);
    if (chunks.length < 2) throw Error('Not enough loaded chunks: ' + chunks.length);
    world.setTimeStage(stage);
    if (world.activeTimeStage !== stage) throw Error('Missing stage ' + stage);
    probe = createProbe(renderer, scene, gl, ext, whole);
    const setFrame = (n) => {
      const x = n * 0.2;
      camera.position.copy(pos).add(new THREE.Vector3(x, 0, Math.sin(n * 0.06) * 1.5));
      camera.lookAt(target.clone().add(new THREE.Vector3(x, 0, 0)));
      camera.updateMatrixWorld(true);
      world.update(1 / 60, camera);
      renderer.info.reset();
      if (!world.render(camera)) throw Error('Post path disabled');
    };
    for (let i = 0; i < 12; i++) {
      probe.begin();
      setFrame(i);
      gl.finish();
      await probe.end(false);
      await delay(0);
    }
    const frames = [];
    let disjoint = 0;
    let previous = counters(renderer);
    let previousCreated = probe.programsCreated;
    let streamEvents = [];
    globalThis.benchStreamEvent = (direction, key) => streamEvents.push({ direction, key });
    for (let i = 0; i < 90 && frames.length < 60; i++) {
      probe.begin();
      setFrame(i + 12);
      const current = counters(renderer);
      const created = probe.programsCreated;

      const traits = {
        frame: i + 12,
        delta: delta(previous, current),
        programsCreated: created - previousCreated,
        streamedIn: streamEvents.filter((e) => e.direction === 'in').map((e) => e.key),
        streamedOut: streamEvents.filter((e) => e.direction === 'out').map((e) => e.key),
      };
      previous = current;
      previousCreated = created;
      streamEvents = [];
      const timing = await probe.end();
      if (!timing) {
        disjoint++;
        continue;
      }
      frames.push({ ...traits, ...timing });
    }
    if (frames.length !== 60) throw Error('Too few valid samples: ' + frames.length);
    const tier = LOOK_QUALITY_TIERS.high;
    const rows = [
      'frame head',
      ...(whole
        ? ['native shadows']
        : Array.from({ length: tier.csmCascades }, (_, i) => 'CSM' + i)),
      ...Array.from({ length: tier.shadowedPointLights }, (_, i) => 'point' + i),
    ];
    for (const row of new Set(frames.flatMap((f) => Object.keys(f.perPass)))) {
      if (!rows.includes(row)) throw Error('Unexpected shadow pass: ' + row);
    }
    const shadow = stats(frames.map((f) => f.shadowMs));
    const total = stats(frames.map((f) => f.totalMs));
    return {
      id,
      stage,
      gpu,
      resolution: [width, height],
      tier: 'high',
      loadedChunks: chunks.length,
      validSamples: frames.length,
      disjoint,
      mode: whole ? 'aggregate' : 'isolated',
      breakdown: Object.fromEntries(
        rows.map((label) => [label, stats(frames.map((f) => f.perPass[label]?.ms ?? 0))]),
      ),
      shadow,
      total,
      gate: total.p95 <= 2.5,
      tailFrames: frames.filter((f) => f.totalMs > 2.5),
      frames,
    };
  } finally {
    delete globalThis.benchStreamEvent;
    probe?.dispose();
    world?.dispose();
    runtime.dispose();
    renderer.dispose();
    canvas.remove();
  }
}

globalThis.runShadowBench = async () => {
  const results = [];
  const whole = new URLSearchParams(location.search).get('mode') === 'aggregate';
  for (const [id, stage] of [
    ['aethelgard_openworld', 'noon'],
    ['metro_crossing', 'night'],
  ]) {
    results.push(await runWorld(id, stage, whole));
  }
  return results;
};
