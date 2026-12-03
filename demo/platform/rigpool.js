import { createRig } from './actors.js';

/**
 * Per-model pool of animated rigs (`createRig` clones). `prewarm` clones at load time so a
 * wave of spawns never stalls on SkeletonUtils clones; `acquire` reuses a free rig (mixer
 * stopped, transform reset, shadows set) and `release` stops it, hides it and returns it.
 * Rigs are parented under `root` (the graphics `sim_root`) when one is given.
 *
 * @param {{assets?:object, root?:import('three').Object3D|null}} opts
 */
export const createRigPool = ({ assets = null, root = null } = {}) => {
  const pools = new Map(); // modelId -> { free: rig[], live: Set<rig> }
  let disposed = false;

  const templateOf = (modelId) => {
    if (!assets?.template) return null;
    if (assets.has && !assets.has('models', modelId)) return null;
    return assets.template('models', modelId) || null;
  };

  const poolOf = (modelId) => {
    let pool = pools.get(modelId);
    if (!pool) pools.set(modelId, (pool = { free: [], live: new Set() }));
    return pool;
  };

  const setShadows = (rig, on) => {
    rig.object.traverse((o) => {
      if (!o.isMesh) return;
      o.castShadow = on;
      o.receiveShadow = on;
    });
    rig.castShadow = on;
  };

  const reset = (rig) => {
    rig.stop();
    const o = rig.object;
    o.position.set(0, 0, 0);
    o.rotation.set(0, 0, 0);
    o.scale.set(1, 1, 1);
  };

  const build = (modelId) => {
    const template = templateOf(modelId);
    if (!template) return null;
    const rig = createRig(template, { castShadow: true });
    rig.modelId = modelId;
    rig.castShadow = true;
    rig.object.name = `pool_${modelId}`;
    rig.object.visible = false;
    root?.add(rig.object);
    return rig;
  };

  /** Clones up to `n` hidden rigs now. Returns how many free rigs the model has afterwards. */
  const prewarm = (modelId, n = 0) => {
    if (disposed) return 0;
    const pool = poolOf(modelId);
    const want = Math.max(0, Math.floor(Number(n) || 0));
    while (pool.free.length + pool.live.size < want) {
      const rig = build(modelId);
      if (!rig) break;
      pool.free.push(rig);
    }
    return pool.free.length;
  };

  const acquire = (modelId, { castShadow = true } = {}) => {
    if (disposed) return null;
    const pool = poolOf(modelId);
    const rig = pool.free.pop() || build(modelId);
    if (!rig) return null;
    reset(rig);
    if (rig.castShadow !== castShadow) setShadows(rig, castShadow);
    if (root && rig.object.parent !== root) root.add(rig.object);
    rig.object.visible = true;
    rig.pooled = true;
    pool.live.add(rig);
    return rig;
  };

  const release = (rig) => {
    if (!rig?.pooled) return;
    const pool = pools.get(rig.modelId);
    if (!pool?.live.has(rig)) return;
    pool.live.delete(rig);
    rig.pooled = false;
    reset(rig);
    rig.object.visible = false;
    if (disposed) rig.dispose();
    else pool.free.push(rig);
  };

  const stats = () => {
    const out = {};
    for (const [id, pool] of pools) out[id] = { live: pool.live.size, free: pool.free.length };
    return out;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const pool of pools.values()) {
      for (const rig of [...pool.free, ...pool.live]) rig.dispose();
      pool.free.length = 0;
      pool.live.clear();
    }
    pools.clear();
  };

  return { prewarm, acquire, release, stats, dispose };
};

/** Null pool for headless graphics: nothing is ever cloned and `acquire` returns null. */
export const NULL_RIG_POOL = Object.freeze({
  isNull: true,
  prewarm: () => 0,
  acquire: () => null,
  release: () => {},
  stats: () => ({}),
  dispose: () => {},
});
