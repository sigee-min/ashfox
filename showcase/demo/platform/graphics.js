import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { createCrowd, NULL_CROWD_PROXY } from './crowd.js';
import { createRigPool, NULL_RIG_POOL } from './rigpool.js';

const MAX_VFX_PER_ID = 32;
const TRACER_CAP = 96;
const DEFAULT_TRACER = 0xffd48a;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

const setVec = (target, p) => {
  if (!p) return target;
  if (Array.isArray(p)) return target.set(p[0] ?? 0, p[1] ?? 0, p[2] ?? 0);
  return target.set(p.x ?? 0, p.y ?? 0, p.z ?? 0);
};

const applyShadows = (object, shadows) => {
  object.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = shadows;
    o.receiveShadow = shadows;
  });
};

const createVfxInstance = (template, root) => {
  // VFX emitters are skinned (one bone per particle), so a plain clone would stay bound to the
  // template skeleton and never animate.
  const object = cloneSkinned(template.scene);
  object.traverse((o) => {
    if (!o.isMesh) return;
    o.frustumCulled = false;
    o.castShadow = false;
    o.receiveShadow = false;
  });
  const mixer = new THREE.AnimationMixer(object);
  const clip = template.animations?.[0] || null;
  const action = clip ? mixer.clipAction(clip) : null;
  object.visible = false;
  root.add(object);
  return { object, mixer, action, duration: clip?.duration || 1, busy: false };
};

/** Inert handle for a VFX that did not spawn. */
const DEAD_HANDLE = (id) => ({ id, alive: false, stop: () => {}, setRotation: () => false });

/**
 * Caller view of a pooled VFX: the pooled Object3D is never exposed, because a recycled
 * instance belongs to its next owner. Every write is a no-op (false) once the handle released.
 */
const publicHandle = (rec) => ({
  id: rec.id,
  get alive() {
    return rec.alive;
  },
  stop: () => rec.release(rec),
  /** Copies an Euler (or `[x, y, z]` YXZ) rotation onto the effect while this handle owns it. */
  setRotation: (r) => {
    if (!rec.alive || !r) return false;
    if (Array.isArray(r)) rec.object.rotation.set(r[0] ?? 0, r[1] ?? 0, r[2] ?? 0, 'YXZ');
    else rec.object.rotation.copy(r);
    return true;
  },
});

const createVfxPools = (root, assets) => {
  const pools = new Map();
  const active = [];
  const scratch = new THREE.Vector3();

  const release = (h) => {
    if (!h.alive) return;
    h.alive = false;
    h.inst.busy = false;
    h.inst.object.visible = false;
    h.inst.action?.stop();
    const i = active.indexOf(h);
    if (i >= 0) active.splice(i, 1);
  };

  const acquire = (id) => {
    const template = assets?.template?.('vfx', id);
    if (!template?.scene) return null;
    let pool = pools.get(id);
    if (!pool) pools.set(id, (pool = []));
    let inst = pool.find((it) => !it.busy);
    if (!inst && pool.length < MAX_VFX_PER_ID) {
      inst = createVfxInstance(template, root);
      pool.push(inst);
    }
    if (!inst) {
      // Pool exhausted: recycle the oldest live handle of this id.
      const oldest = active.find((h) => h.id === id);
      if (!oldest) return null;
      inst = oldest.inst;
      release(oldest);
    }
    inst.busy = true;
    return inst;
  };

  const spawn = (
    id,
    { position, yaw = 0, pitch = 0, scale = 1, loop = false, follow, life } = {},
  ) => {
    const inst = acquire(id);
    if (!inst) return DEAD_HANDLE(id);
    const { object, action, duration } = inst;
    setVec(object.position, position);
    object.rotation.set(pitch, yaw, 0, 'YXZ');
    object.scale.setScalar(scale);
    object.visible = true;
    if (action) {
      action.reset();
      action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
      action.clampWhenFinished = !loop;
      action.play();
      inst.mixer.update(0);
    }
    const rec = {
      id,
      inst,
      object,
      alive: true,
      age: 0,
      life: loop ? (life ?? Infinity) : (life ?? duration),
      follow: follow || null,
      followParented: Boolean(follow?.parent),
      release,
    };
    active.push(rec);
    return publicHandle(rec);
  };

  const update = (dt) => {
    for (const h of [...active]) {
      h.age += dt;
      if (h.age >= h.life || (h.followParented && !h.follow.parent)) {
        release(h);
        continue;
      }
      if (h.follow) h.object.position.copy(h.follow.getWorldPosition(scratch));
      h.inst.mixer.update(dt);
    }
  };

  const dispose = () => {
    for (const h of [...active]) release(h);
    for (const pool of pools.values()) {
      for (const inst of pool) {
        inst.mixer.stopAllAction();
        inst.mixer.uncacheRoot(inst.object);
        inst.object.removeFromParent();
      }
    }
    pools.clear();
  };

  return { spawn, update, dispose, activeCount: () => active.length };
};

const createTracerPool = (root, cap = TRACER_CAP) => {
  const geo = new THREE.BoxGeometry(0.035, 0.035, 1);
  const mat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = new THREE.InstancedMesh(geo, mat, cap);
  mesh.name = 'sim_tracers';
  mesh.frustumCulled = false;
  mesh.count = 0;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  root.add(mesh);
  const live = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const zAxis = new THREE.Vector3(0, 0, 1);
  const dir = new THREE.Vector3();
  const tint = new THREE.Color();

  const add = (from, to, { color = DEFAULT_TRACER, life = 0.08 } = {}) => {
    if (live.length >= cap) live.shift();
    live.push({
      from: setVec(new THREE.Vector3(), from),
      to: setVec(new THREE.Vector3(), to),
      color: new THREE.Color(color),
      age: 0,
      life: Math.max(1e-3, life),
    });
  };

  const update = (dt) => {
    let n = 0;
    for (let i = live.length - 1; i >= 0; i -= 1) {
      live[i].age += dt;
      if (live[i].age > live[i].life) live.splice(i, 1);
    }
    for (const tr of live) {
      // A short bright slug travelling from muzzle to impact.
      const u = tr.age / tr.life;
      a.lerpVectors(tr.from, tr.to, clamp01(u * 1.3 - 0.35));
      b.lerpVectors(tr.from, tr.to, clamp01(u * 1.3));
      const len = a.distanceTo(b);
      if (len < 1e-3) continue;
      dir.subVectors(b, a).divideScalar(len);
      q.setFromUnitVectors(zAxis, dir);
      s.set(1, 1, len);
      m4.compose(a.add(b).multiplyScalar(0.5), q, s);
      mesh.setMatrixAt(n, m4);
      mesh.setColorAt(n, tint.copy(tr.color));
      n += 1;
    }
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  };

  const dispose = () => {
    mesh.removeFromParent();
    mesh.dispose?.();
    geo.dispose();
    mat.dispose();
  };

  return { add, update, dispose };
};

/**
 * Render side of a simulation: a `sim_root` group outside the LOD-managed world root, pooled
 * skinned VFX, instanced tracers, a per-model rig pool (`rigs`) and instanced bind-pose crowd
 * proxies (`crowd(modelId, cap)`).
 *
 * @param {{scene:THREE.Scene, renderer?:THREE.WebGLRenderer, assets?:object}} opts
 */
export const createGraphics = ({ scene, renderer = null, assets = null } = {}) => {
  const root = new THREE.Group();
  root.name = 'sim_root';
  scene?.add(root);
  const vfx = createVfxPools(root, assets);
  const tracers = createTracerPool(root);
  const rigs = createRigPool({ assets, root });
  const crowd = createCrowd({ assets, root });

  return {
    headless: false,
    root,
    renderer,
    rigs,
    add: (object3d, { shadows = true } = {}) => {
      if (!object3d) return object3d;
      applyShadows(object3d, shadows);
      root.add(object3d);
      return object3d;
    },
    remove: (object3d) => {
      object3d?.removeFromParent();
    },
    /** Sets cast/receive shadow on every mesh under `object3d`. */
    setShadow: (object3d, on) => {
      if (object3d?.traverse) applyShadows(object3d, Boolean(on));
    },
    crowd: (modelId, cap) => crowd.proxy(modelId, cap),
    spawnVfx: (id, opts) => vfx.spawn(id, opts),
    tracer: (from, to, opts) => tracers.add(from, to, opts),
    frameUpdate: (dt) => {
      vfx.update(dt);
      tracers.update(dt);
      crowd.frameUpdate(dt);
    },
    getStats: () => ({
      vfx: vfx.activeCount(),
      objects: root.children.length,
      rigs: rigs.stats(),
      crowd: crowd.stats(),
    }),
    dispose: () => {
      vfx.dispose();
      tracers.dispose();
      rigs.dispose();
      crowd.dispose();
      root.removeFromParent();
    },
  };
};

/** Headless stand-in with the same API as `createGraphics`. */
export const createNullGraphics = () => {
  const root = new THREE.Group();
  root.name = 'sim_root';
  return {
    headless: true,
    root,
    renderer: null,
    add: (object3d) => {
      if (object3d) root.add(object3d);
      return object3d;
    },
    remove: (object3d) => {
      object3d?.removeFromParent();
    },
    rigs: NULL_RIG_POOL,
    setShadow: () => {},
    crowd: () => NULL_CROWD_PROXY,
    spawnVfx: (id) => DEAD_HANDLE(id),
    tracer: () => {},
    frameUpdate: () => {},
    getStats: () => ({ vfx: 0, objects: 0 }),
    dispose: () => {},
  };
};
