import * as THREE from 'three';
import { loadRapier, createPhysics } from './physics.js';
import { createHeightSampler, createWorldAnchors } from './terrain.js';
import { buildTerrainColliders, buildStructureColliders } from './colliders.js';
import { createAssetLibrary } from './assets.js';
import { createGraphics, createNullGraphics } from './graphics.js';
import { createAudio, createNullAudio } from './audio.js';
import { createGame } from './game.js';
import { createDirector } from './director.js';
import { createInput } from './input.js';
import { createFollowCamera } from './follow.js';
import { createHud } from './hud.js';
import { createWidgets, createNullWidgets } from './widgets.js';
import { createSky, createNullSky } from './sky.js';
import { bindPlayerShell, projectTo } from './shell.js';

/**
 * Game session: boots physics on the loaded world, builds level colliders, loads the
 * game's assets and runs its `setup` on a fresh game. The player drives it through
 * input, the follow camera and the HUD; the director only films the start-menu backdrop
 * and the fallen player. Flow: start menu → running ⇄ paused → spectate → end menu.
 */

const LOD0_RE = /(?:^|_)LOD0$/i;
const SPECTATE_SEC = 3;

const abortError = () => new DOMException('Aborted', 'AbortError');
const throwIfAborted = (signal) => {
  if (signal?.aborted) throw abortError();
};
const hasDom = () => typeof window !== 'undefined' && typeof document !== 'undefined';
const nowMs = () => globalThis.performance?.now?.() ?? Date.now();

const findLod0 = (root) => {
  let found = null;
  root.traverse((o) => {
    if (!found && LOD0_RE.test(o.name || '')) found = o;
  });
  return found;
};

/** Mesh bounds expressed in `frame`'s local space (frame transform excluded). */
const localBounds = (subject, frame) => {
  const inv = new THREE.Matrix4().copy(frame.matrixWorld).invert();
  const rel = new THREE.Matrix4();
  const part = new THREE.Box3();
  const box = new THREE.Box3();
  subject.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    let local = null;
    if (o.isInstancedMesh) {
      if (!o.boundingBox) o.computeBoundingBox?.();
      local = o.boundingBox;
    } else {
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      local = o.geometry.boundingBox;
    }
    if (!local || local.isEmpty()) return;
    rel.multiplyMatrices(inv, o.matrixWorld);
    box.union(part.copy(local).applyMatrix4(rel));
  });
  return box;
};

/**
 * Local (south-facing, pad-origin) AABB per structure id, measured from the world root's
 * placed clones (`settlement_structures/structure_<alias>`), LOD0 subtree when present.
 */
export const measureStructureBounds = (root, manifest) => {
  const out = {};
  const group = root?.getObjectByName?.('settlement_structures');
  if (!group) return out;
  const byAlias = new Map();
  for (const s of manifest?.settlements || []) {
    for (const p of s.placements || []) byAlias.set(p.alias, p.structure);
  }
  group.updateMatrixWorld(true);
  for (const clone of group.children) {
    const alias = clone.userData?.placement ?? String(clone.name).replace(/^structure_/, '');
    const id = byAlias.get(alias);
    if (!id || out[id]) continue;
    const box = localBounds(findLod0(clone) || clone, clone);
    if (!box.isEmpty()) out[id] = { min: box.min.toArray(), max: box.max.toArray() };
  }
  return out;
};

/** Compiled `.structure.json` per structure id, from the placed clones' `userData.playable`. */
export const collectStructurePlayable = (root, manifest) => {
  const out = {};
  const group = root?.getObjectByName?.('settlement_structures');
  if (!group) return out;
  const byAlias = new Map();
  for (const s of manifest?.settlements || []) {
    for (const p of s.placements || []) byAlias.set(p.alias, p.structure);
  }
  for (const clone of group.children) {
    const alias = clone.userData?.placement ?? String(clone.name).replace(/^structure_/, '');
    const id = byAlias.get(alias);
    if (id && !out[id] && clone.userData?.playable) out[id] = clone.userData.playable;
  }
  return out;
};

/** Localised strings that still expose `en`/`ko` tables for consumers that index by lang. */
const localStrings = (strings, lang) => ({
  ...(strings || {}),
  ...(strings?.en || {}),
  ...(strings?.[lang] || {}),
});

const isDead = (e) =>
  !e ||
  e.alive === false ||
  e.dead === true ||
  (typeof e.hp === 'number' && e.hp <= 0) ||
  [e.fsm, e.machine, e.brain].some((m) => m?.state === 'dead');

const positionOf = (e) => {
  const p = e?.position ?? e?.pos ?? e?.object?.position ?? e?.rig?.object?.position;
  if (Array.isArray(p)) return p.slice(0, 3);
  if (p && typeof p.x === 'number') return [p.x, p.y, p.z];
  return null;
};

/** 'victory' | 'defeat' from `'victory'`, `{ result }`, `{ outcome }` or `{ winner }`. */
export const resultKind = (result) => {
  const raw =
    typeof result === 'string' ? result : result?.result || result?.outcome || result?.winner;
  return raw === 'victory' || raw === 'player' || raw === 'defenders' ? 'victory' : 'defeat';
};

const createWorldPhysics = (RAPIER, manifest, heightBins, bounds, playable) => {
  const physics = createPhysics(RAPIER);
  buildTerrainColliders(physics, manifest, heightBins);
  const structures = buildStructureColliders(physics, manifest, bounds, playable);
  if (structures.boundsOnly.length > 0) {
    console.warn(
      `[ashfox demo] no compiled .structure.json for ${structures.boundsOnly.join(', ')}; ` +
        'those placements collide as one bounds box.',
    );
  }
  physics.updateQueries();
  return physics;
};

const makeCamera = (fov, name) => {
  const camera = new THREE.PerspectiveCamera(fov, 1, 0.1, 3000);
  camera.name = name;
  return camera;
};

/** Loads everything a run needs once per session: rapier, bounds, terrain probes, assets. */
const loadServices = async (opts) => {
  const { def, record, world, scene, renderer, signal, onProgress, loadGlb } = opts;
  const { root, manifest, heightBins } = world || {};
  if (!manifest) throw new Error(`Game ${def.id} needs its world loaded first`);
  const RAPIER = await loadRapier(record?.physicsHref);
  throwIfAborted(signal);
  const assets = createAssetLibrary({ hrefs: record?.assets || {}, signal, onProgress, loadGlb });
  try {
    await assets.load();
    throwIfAborted(signal);
  } catch (err) {
    assets.dispose();
    throw err;
  }
  return {
    RAPIER,
    manifest,
    heightBins,
    bounds: { ...measureStructureBounds(root, manifest), ...(record?.structureBounds || {}) },
    playable: collectStructurePlayable(root, manifest),
    sampleHeight: createHeightSampler(manifest, heightBins),
    anchors: createWorldAnchors(manifest),
    assets,
    graphics: scene ? createGraphics({ scene, renderer, assets }) : createNullGraphics(),
    audio: hasDom() ? createAudio(assets.soundHrefs || {}) : createNullAudio(),
    followCamera: makeCamera(60, `game_follow_${def.id}`),
    directorCamera: makeCamera(50, `game_director_${def.id}`),
  };
};

/** One game run at a time: physics, game, follow camera, director and the def's setup. */
const createRunner = (svc, opts) => {
  const { def, host, lang, signal, input, hud, strings, reducedMotion, widgets, sky } = opts;
  const st = { seed: opts.seed, run: null, generation: 0, disposed: false, dims: null };

  const teardown = () => {
    const run = st.run;
    st.run = null;
    if (!run) return;
    run.offEnd?.();
    run.director.dispose();
    run.follow.dispose?.();
    svc.audio.stopLoops?.();
    run.game.dispose();
  };

  /** Wraps follow.setTarget so the session knows the player the def created. */
  const watchTarget = (run) => {
    const setTarget = run.follow.setTarget?.bind(run.follow);
    run.follow.setTarget = (entity, ...rest) => {
      run.player = entity ?? null;
      return setTarget?.(entity, ...rest);
    };
  };

  /**
   * Holds back a defeat that lands while the player has just fallen, so the world keeps
   * playing under the spectating director before the end menu.
   */
  const deferEnd = (run) => {
    const end = run.game.end;
    run.flushEnd = () => {
      const pending = run.pendingEnd;
      run.pendingEnd = undefined;
      return pending === undefined ? false : end(pending);
    };
    run.game.end = (result) => {
      if (run.player && isDead(run.player) && run.deathAt === null) opts.onDeath(run);
      if (run.deathAt !== null && run.clock < run.deathAt + SPECTATE_SEC) {
        run.pendingEnd = result ?? null;
        return true;
      }
      return end(result);
    };
  };

  const boot = async () => {
    teardown();
    const gen = ++st.generation;
    const { RAPIER, manifest, heightBins, bounds, playable } = svc;
    const physics = createWorldPhysics(RAPIER, manifest, heightBins, bounds, playable);
    const game = createGame({ physics, graphics: svc.graphics, audio: svc.audio, seed: st.seed });
    const follow = createFollowCamera({
      camera: svc.followCamera,
      physics,
      sampleHeight: svc.sampleHeight,
      reducedMotion,
    });
    const director = createDirector({
      camera: svc.directorCamera,
      game,
      sampleHeight: svc.sampleHeight,
      physics,
      home: def.cameraHome ?? null,
      seed: Math.imul(st.seed, 2654435761) >>> 0,
    });
    const run = { game, physics, follow, director, player: null, handle: null, clock: 0 };
    Object.assign(run, { deathAt: null, endAt: null, pendingEnd: undefined });
    watchTarget(run);
    deferEnd(run);
    const ctx = {
      physics,
      assets: svc.assets,
      graphics: svc.graphics,
      audio: svc.audio,
      anchors: svc.anchors,
      sampleHeight: svc.sampleHeight,
      rng: game.rng,
      lang,
      manifest,
      host,
      input,
      follow,
      hud,
      strings,
      camera: svc.followCamera,
      renderCamera: () => svc.cams.active(),
      reducedMotion,
      widgets,
      sky,
      project: opts.project,
      get errors() {
        return game.errors ?? 0;
      },
    };
    try {
      run.handle = (await def.setup(game, ctx)) ?? null;
    } catch (err) {
      director.dispose();
      game.dispose();
      throw err;
    }
    if (gen !== st.generation || st.disposed || signal?.aborted) {
      director.dispose();
      game.dispose();
      return null;
    }
    run.player = run.player ?? run.handle?.player ?? ctx.player ?? game.query('player')[0] ?? null;
    run.offEnd = game.on('end', () => {
      run.endAt = run.clock;
    });
    st.run = run;
    if (st.dims) {
      follow.resize?.(st.dims.w, st.dims.h);
      director.resize(st.dims.w, st.dims.h);
    }
    return run;
  };

  const dispose = () => {
    if (st.disposed) return;
    st.disposed = true;
    st.generation += 1;
    teardown();
    svc.graphics.dispose();
    svc.audio.dispose?.();
    svc.assets.dispose();
  };

  return { st, boot, dispose };
};

/**
 * @param {object} opts
 * @param {object} opts.def       game definition (`games/<id>/index.js`)
 * @param {object} opts.record    catalog game record ({ id, physicsHref, assets, structureBounds? })
 * @param {{root:THREE.Object3D, manifest:object, heightBins:Map}} opts.world
 * @param {THREE.Scene} [opts.scene]
 * @param {THREE.WebGLRenderer} [opts.renderer]
 * @param {HTMLElement} [opts.host]     stage host: input, pointer lock and the HUD live here
 * @param {AbortSignal} [opts.signal]
 * @param {string} [opts.lang]
 * @param {boolean} [opts.reducedMotion]
 * @param {Function} [opts.onProgress]  asset load progress 0..1
 * @param {Function} [opts.loadGlb]   host GLB loader `(href, { signal, onProgress }) => gltf`
 * @param {Function} [opts.onQuit]      the player chose Quit (viewer calls stopGame)
 * @param {Function} [opts.onChange]    menu / lifecycle changed (viewer emits state)
 */
export const createGameSession = async (opts) => {
  const { def, record, host = null, signal, lang = 'en', reducedMotion = false } = opts;
  if (!def || typeof def.setup !== 'function') throw new Error('Game definition needs setup()');
  const svc = await loadServices({ ...opts, scene: opts.scene ?? null });
  const strings = localStrings(def.strings, lang);
  const input = createInput({ host, enabled: false, bindings: def.input ?? null });
  const hud = createHud({ host, strings: def.strings, lang, reducedMotion });
  const cams = (svc.cams = {}); // `active()`: the render camera (kit LOD, culling, audio)
  const project = (pos) => projectTo(cams.active?.(), cams.dims?.(), pos);
  const widgets = host
    ? createWidgets({ hud, input, strings: def.strings, lang, reducedMotion, project })
    : createNullWidgets();
  const manifest = opts.world?.manifest ?? null;
  const sky = opts.atmosphere
    ? createSky({ atmosphere: opts.atmosphere, manifest })
    : createNullSky({ manifest });
  const notify = () => opts.onChange?.();
  const ui = { menu: 'start', useDirector: true, muted: false, pausedAt: 0 };
  const seed = Number.isFinite(record?.seed) ? record.seed : (def.seed ?? 1);
  const runner = createRunner(svc, {
    def,
    host,
    lang,
    signal,
    seed,
    input,
    hud,
    strings,
    reducedMotion,
    widgets,
    sky,
    project,
    onDeath: (run) => spectate(run),
  });
  const { st } = runner;
  cams.active = () => (ui.useDirector ? svc.directorCamera : svc.followCamera);
  cams.dims = () => st.dims ?? { w: host?.clientWidth || 1, h: host?.clientHeight || 1 };
  const life = () => st.run?.game.lifecycle.state ?? 'loading';

  const useCamera = (director) => {
    ui.useDirector = director;
    svc.audio.setListener?.(cams.active());
  };
  const showMenu = (kind, data) => {
    ui.menu = kind;
    input.setEnabled(kind === null && life() === 'running' && widgets.top() === null);
    hud.showMenu(kind, data);
    notify();
  };
  const setMuted = (on) => {
    ui.muted = Boolean(on);
    if (!ui.muted) svc.audio.enable?.();
    svc.audio.setMuted?.(ui.muted);
    return ui.muted;
  };

  function spectate(run) {
    if (run.deathAt !== null) return;
    run.deathAt = run.clock;
    input.setEnabled(false);
    input.unlock?.();
    useCamera(true);
    run.director.cut('orbit', { position: positionOf(run.player), kind: 'fallen' });
    notify();
  }

  const play = () => {
    const run = st.run;
    if (!run) return;
    setMuted(ui.muted);
    run.game.start();
    run.game.emit('start', { seed: st.seed });
    run.handle?.start?.();
    run.follow.snap?.();
    useCamera(false);
    showMenu(null);
  };

  const pause = () => {
    if (life() !== 'running' || st.run.deathAt !== null) return;
    st.run.game.pause();
    svc.audio.pauseLoops?.();
    input.unlock?.();
    ui.pausedAt = nowMs();
    showMenu('pause');
  };

  const resume = () => {
    if (life() !== 'paused') return;
    st.run.game.resume();
    svc.audio.resumeLoops?.();
    showMenu(null);
    input.lock?.();
  };

  const restart = async () => {
    showMenu(null);
    st.seed += 1;
    if (!(await runner.boot())) return false;
    play();
    input.lock?.();
    return true;
  };

  const endMenu = (run) => {
    const result = run.game.result;
    const stats = result?.stats ?? def.stats?.(run.game) ?? null;
    input.unlock?.();
    if (run.deathAt === null) run.director.cut('orbit', { position: positionOf(run.player) });
    useCamera(true);
    const kind = def.endMenu ?? def.spec?.endMenu ?? undefined;
    showMenu(resultKind(result), { result, stats, time: run.game.time, seed: st.seed, kind });
  };

  widgets.onAction((w, a, p) => st.run?.handle?.intent?.(w, a, p));
  hud.onAction((action, kind) => {
    if (action === 'start') {
      play();
      input.lock?.();
    } else if (action === 'resume') resume();
    else if (action === 'restart') restart().catch((err) => console.warn('[game] restart', err));
    else if (action === 'quit') opts.onQuit?.();
    else st.run?.handle?.intent?.('menu', action, { kind });
  });

  const shell = { state: life, menu: () => ui.menu, pause, resume };
  shell.quit = () => opts.onQuit?.();
  shell.canResumeKey = () => nowMs() - ui.pausedAt > 400;
  shell.spectating = () => (st.run?.deathAt ?? null) !== null;
  shell.modal = () => widgets.top() !== null;
  const unbind = bindPlayerShell(shell, { host, input });

  /** Gamepad on menus: Start/B resume a pause, the d-pad moves focus, A (or Start) clicks it. */
  const menuPad = () => {
    const pad = input.pollMenu?.();
    if (!pad) return;
    if (ui.menu === 'pause' && (pad.start || pad.back)) {
      if (shell.canResumeKey()) resume();
      return;
    }
    const step = (pad.down || pad.right ? 1 : 0) - (pad.up || pad.left ? 1 : 0);
    if (step) hud.focusMenu?.(step);
    if (!pad.confirm && !pad.start) return;
    const focused = hasDom() ? document.activeElement : null;
    if (focused?.tagName === 'BUTTON' && host?.contains?.(focused)) focused.click();
  };

  /** Per-frame flow: deaths, deferred defeat, end menu timing. */
  const tickFlow = (run, frameDt) => {
    run.clock += frameDt;
    if (run.deathAt === null && run.player && isDead(run.player) && life() === 'running') {
      spectate(run);
    }
    if (run.pendingEnd !== undefined && run.clock >= run.deathAt + SPECTATE_SEC) run.flushEnd();
    // A def that never ends on the player's death still gets its defeat.
    if (run.deathAt !== null && life() === 'running' && run.clock > run.deathAt + 5) {
      run.game.end({ result: 'defeat', reason: 'player_dead' });
    }
    if (life() !== 'ended' || ui.menu === 'victory' || ui.menu === 'defeat') return;
    const spectateUntil = run.deathAt === null ? 0 : run.deathAt + SPECTATE_SEC;
    if (run.clock >= Math.max(run.endAt ?? run.clock, spectateUntil)) endMenu(run);
  };

  const update = (frameDt) => {
    const run = st.run;
    if (st.disposed || !run) return false;
    const dt = Math.min(0.1, Math.max(0, Number(frameDt) || 0));
    input.poll?.(dt);
    if (ui.menu !== null) menuPad();
    else if (widgets.top() !== null) widgets.pad?.(input.pollMenu?.());
    let steps = 0;
    if (life() === 'running') {
      if (ui.menu === null && run.deathAt === null && input.pressed?.('pause')) pause();
      else if (!widgets.pausing()) {
        steps = run.game.advance(dt);
        run.handle?.frame?.(dt);
        svc.graphics.frameUpdate?.(dt * run.game.speed * run.game.timeScale);
      }
    } else if (ui.menu !== 'pause') svc.graphics.frameUpdate?.(dt);
    tickFlow(run, dt);
    if (ui.useDirector) run.director.update(dt);
    else if (life() === 'running') run.follow.update(dt, input);
    const view = typeof def.view === 'function' && life() !== 'loading' ? def.view(run.game) : null;
    if (view) {
      hud.update({ ...view, spectating: shell.spectating() });
      widgets.update(view.widgets ?? {});
    }
    // Edges survive frames that ran no fixed step (high-refresh displays) so presses reach
    // the next step; look/zoom are per rendered frame.
    input.consumeLook?.();
    if (steps > 0 || life() !== 'running') input.consumeEdges?.();
    return true;
  };

  try {
    await runner.boot();
    throwIfAborted(signal);
  } catch (err) {
    unbind();
    widgets.dispose();
    hud.dispose();
    input.dispose();
    runner.dispose();
    throw err;
  }
  st.run.director.cut('establish');
  useCamera(true);
  showMenu('start', { title: def.title?.[lang] ?? def.title?.en ?? def.id, seed: st.seed });

  return {
    id: def.id,
    get camera() {
      return ui.useDirector ? svc.directorCamera : svc.followCamera;
    },
    update,
    start: play,
    pause,
    resume,
    restart,
    setMuted,
    resize(w, h) {
      st.dims = { w, h };
      for (const cam of [svc.followCamera, svc.directorCamera]) {
        cam.aspect = Math.max(1, w) / Math.max(1, h);
        cam.updateProjectionMatrix();
      }
      st.run?.follow.resize?.(w, h);
      st.run?.director.resize(w, h);
    },
    getState: () => ({
      id: def.id,
      state: life(),
      paused: life() === 'paused',
      menu: ui.menu,
      camera: ui.useDirector ? 'director' : 'follow',
      spectating: shell.spectating(),
      muted: ui.muted,
      seed: st.seed,
      time: st.run?.game.time ?? 0,
      locked: Boolean(input.isLocked?.()),
      stats: st.run?.game.getStats?.() ?? null,
      result: st.run?.game.result ?? null,
    }),
    dispose() {
      unbind();
      input.unlock?.();
      input.dispose();
      widgets.dispose();
      hud.dispose();
      runner.dispose();
    },
  };
};
