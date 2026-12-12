import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LOOK_QUALITY_TIERS } from '../../../packages/library/sdk/spec/look';
import { createAshfoxRuntime } from '../../../packages/library/sdk/three/adapters/v185';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const percentile = (values, p) =>
  values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] : 0;
const stats = (values) =>
  values.length
    ? {
        count: values.length,
        p50: percentile(values, 0.5),
        p95: percentile(values, 0.95),
        max: Math.max(...values),
      }
    : { count: 0, p50: 0, p95: 0, max: 0 };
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
  function timed(label, submit, meta = undefined) {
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
        meta,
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
    for (const { light, mask, staticMask } of masks) {
      if (mask) pendingDirtyFaces.push({ light: pointLabel(light), mask, staticMask });
    }
  };
  globalThis.benchSubmittedFace = (light, face, staticDirty) => {
    if (!samples) return;
    dirtyFaces.push({ light: pointLabel(light), face, staticDirty });
  };
  globalThis.benchPointFace = (light, face, phase, submit) => {
    if (!samples) return submit();
    const label = pointLabel(light);
    frameHead();
    return timed(label, submit, { light: label, face, phase });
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
      const pointSubmissions = [];
      for (const { query, label, meta, ...sample } of frame) {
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
        if (meta) {
          pointSubmissions.push({
            light: meta.light,
            face: meta.face,
            phase: meta.phase,
            ms: pass,
            draws: sample.draws,
            casters: sample.casters,
          });
        }
      }
      const error = gl.getError();
      if (error) throw Error('WebGL error ' + error);
      if (disjoint) return undefined;
      const faceTimings = dirtyFaces.map((entry) => {
        const matching = pointSubmissions.filter(
          (s) => s.light === entry.light && s.face === entry.face,
        );
        const sumPhase = (phase) =>
          matching.filter((s) => s.phase === phase).reduce((sum, s) => sum + s.ms, 0);
        const drawsPhase = (phase) =>
          matching.filter((s) => s.phase === phase).reduce((sum, s) => sum + s.draws, 0);
        const staticMs = sumPhase('static');
        const copyMs = sumPhase('copy');
        const dynamicMs = sumPhase('dynamic');
        return {
          ...entry,
          staticMs,
          copyMs,
          dynamicMs,
          totalMs: staticMs + copyMs + dynamicMs,
          staticDraws: drawsPhase('static'),
          dynamicDraws: drawsPhase('dynamic'),
        };
      });
      const shadowMs = Object.entries(perPass)
        .filter(([label]) => label !== 'frame head')
        .reduce((sum, [, row]) => sum + row.ms, 0);
      return {
        perPass,
        pointSubmissions,
        faceTimings,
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
      delete globalThis.benchSubmittedFace;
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
      await nextFrame();
      probe.begin();
      setFrame(i);
      gl.finish();
      await probe.end(false);
    }
    const tier = LOOK_QUALITY_TIERS.high;
    const frames = [];
    let disjoint = 0;
    let previous = counters(renderer);
    let previousCreated = probe.programsCreated;
    let streamEvents = [];
    globalThis.benchStreamEvent = (direction, key) => streamEvents.push({ direction, key });
    for (let i = 0; i < 90 && frames.length < 60; i++) {
      await nextFrame();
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
      // Retire this frame's main/post pass before the next frame's shadow queries begin
      // so main-pass reads of CSM0 cannot stall the next frame's CSM0 write query.
      gl.finish();
      if (!timing) {
        disjoint++;
        continue;
      }
      if (timing.dirtyFaces.length > tier.pointShadowFacesPerFrame) {
        throw Error(
          `Frame ${traits.frame} submitted ${timing.dirtyFaces.length} point faces > budget ${tier.pointShadowFacesPerFrame}`,
        );
      }
      frames.push({ ...traits, ...timing });
    }
    if (frames.length !== 60) throw Error('Too few valid samples: ' + frames.length);
    const pointLabels = Array.from({ length: tier.shadowedPointLights }, (_, i) => 'point' + i);
    const rows = [
      'frame head',
      ...(whole
        ? ['native shadows']
        : Array.from({ length: tier.csmCascades }, (_, i) => 'CSM' + i)),
      ...pointLabels,
    ];
    for (const row of new Set(frames.flatMap((f) => Object.keys(f.perPass)))) {
      if (!rows.includes(row)) throw Error('Unexpected shadow pass: ' + row);
    }
    const shadow = stats(frames.map((f) => f.shadowMs));
    const total = stats(frames.map((f) => f.totalMs));
    const allFaces = frames.flatMap((f) => f.faceTimings);
    const byFaceCount = {};
    for (const n of new Set(frames.map((f) => f.dirtyFaces.length)).values()) {
      const group = frames.filter((f) => f.dirtyFaces.length === n);
      const pointMs = group.map((f) =>
        pointLabels.reduce((sum, label) => sum + (f.perPass[label]?.ms ?? 0), 0),
      );
      byFaceCount[String(n)] = {
        frames: group.length,
        pointMs: stats(pointMs),
        shadowMs: stats(group.map((f) => f.shadowMs)),
      };
    }
    const perLight = Object.fromEntries(
      pointLabels.map((label) => {
        const subs = frames.flatMap((f) => f.pointSubmissions.filter((s) => s.light === label));
        const faces = allFaces.filter((f) => f.light === label);
        const phaseStats = (phase) => stats(subs.filter((s) => s.phase === phase).map((s) => s.ms));
        return [
          label,
          {
            frameMs: stats(frames.map((f) => f.perPass[label]?.ms ?? 0)),
            submittedFaces: faces.length,
            perFaceMs: stats(faces.map((f) => f.totalMs)),
            prepareMs: phaseStats('prepare'),
            staticMs: phaseStats('static'),
            copyMs: phaseStats('copy'),
            dynamicMs: phaseStats('dynamic'),
          },
        ];
      }),
    );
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
      perLight,
      byFaceCount,
      faceCostSplit: {
        submittedFaces: allFaces.length,
        maxFacesInFrame: Math.max(0, ...frames.map((f) => f.dirtyFaces.length)),
        perFaceMs: stats(allFaces.map((f) => f.totalMs)),
        staticRenderMs: stats(allFaces.filter((f) => f.staticDirty).map((f) => f.staticMs)),
        staticCopyMs: stats(allFaces.map((f) => f.copyMs)),
        dynamicDrawMs: stats(allFaces.filter((f) => f.dynamicDraws > 0).map((f) => f.dynamicMs)),
      },
      shadow,
      total,
      gate: shadow.p95 <= 2.5,
      tailFrames: frames.filter((f) => f.shadowMs > 2.5),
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
  if (!SHOWCASE_WORLDS.length) throw Error('No public worlds to benchmark');
  for (const id of SHOWCASE_WORLDS) {
    for (const stage of ['noon', 'night']) results.push(await runWorld(id, stage, whole));
  }
  return results;
};
