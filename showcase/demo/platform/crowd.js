import * as THREE from 'three';

/**
 * Far-render crowd proxies: one `InstancedMesh` per LOD0 mesh of a model, drawn in bind pose
 * (no skinning, no shadows). Each instance gets a cheap vertex bob in the vertex shader keyed
 * by its instance id, so a distant horde reads as alive. Frame side only: nothing here feeds
 * the simulation.
 */

const DEFAULT_CAP = 128;
const BOB_HEIGHT = 0.04;
const BOB_RATE = 7.5;

const findLod0 = (root) => {
  let hit = null;
  root.traverse((o) => {
    if (!hit && /LOD0$/.test(o.name || '')) hit = o;
  });
  return hit;
};

/** Meshes of the model's LOD0 node (or the whole scene) with their transform in model space. */
const collectParts = (scene) => {
  scene.updateMatrixWorld(true);
  const inverseRoot = scene.matrixWorld.clone().invert();
  const parts = [];
  (findLod0(scene) || scene).traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const local = new THREE.Matrix4().multiplyMatrices(inverseRoot, o.matrixWorld);
    parts.push({ geometry: o.geometry, material: o.material, local });
  });
  return parts;
};

const bobMaterial = (source, uniforms) => {
  const mats = Array.isArray(source) ? source : [source];
  const out = mats.map((m) => {
    const mat = (m || new THREE.MeshStandardMaterial()).clone();
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uCrowdTime = uniforms.uCrowdTime;
      shader.vertexShader = `uniform float uCrowdTime;\n${shader.vertexShader}`.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
#ifdef USE_INSTANCING
  float crowdPhase = float(gl_InstanceID) * 1.7;
  transformed.y += abs(sin(uCrowdTime * ${BOB_RATE.toFixed(2)} + crowdPhase)) * ${BOB_HEIGHT.toFixed(3)};
#endif`,
      );
    };
    mat.customProgramCacheKey = () => 'ashfox_crowd_bob';
    return mat;
  });
  return Array.isArray(source) ? out : out[0];
};

const createProxy = (parts, cap, add, uniforms) => {
  const meshes = parts.map(({ geometry, material }) => {
    const mesh = new THREE.InstancedMesh(geometry, bobMaterial(material, uniforms), cap);
    mesh.name = 'sim_crowd';
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    add(mesh);
    return mesh;
  });
  const zero = new THREE.Matrix4().makeScale(0, 0, 0);
  const used = new Uint8Array(cap);
  const freeList = [];
  const m4 = new THREE.Matrix4();
  const world = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  let high = 0; // instances [0, high) are drawn
  let dirty = false;

  const write = (i, matrix) => {
    for (let k = 0; k < meshes.length; k += 1) {
      if (matrix === zero) meshes[k].setMatrixAt(i, zero);
      else meshes[k].setMatrixAt(i, m4.multiplyMatrices(world, parts[k].local));
    }
    dirty = true;
  };

  const alloc = () => {
    let i = -1;
    while (freeList.length) {
      const j = freeList.pop();
      if (!used[j]) {
        i = j;
        break;
      }
    }
    if (i < 0 && high < cap) i = high;
    if (i < 0) return -1;
    used[i] = 1;
    if (i >= high) high = i + 1;
    write(i, zero);
    return i;
  };

  const set = (i, x, y, z, yaw = 0, scale = 1) => {
    if (!(i >= 0 && i < cap) || !used[i]) return;
    q.setFromAxisAngle(up, yaw);
    world.compose(pos.set(x, y, z), q, scl.setScalar(scale));
    write(i, world);
  };

  const hide = (i) => {
    if (i >= 0 && i < cap && used[i]) write(i, zero);
  };

  const free = (i) => {
    if (!(i >= 0 && i < cap) || !used[i]) return;
    write(i, zero);
    used[i] = 0;
    freeList.push(i);
    while (high > 0 && !used[high - 1]) high -= 1;
  };

  return {
    cap,
    meshes,
    alloc,
    set,
    hide,
    free,
    get count() {
      return used.reduce((a, b) => a + b, 0);
    },
    flush: () => {
      if (!dirty) return;
      dirty = false;
      for (const mesh of meshes) {
        mesh.count = high;
        mesh.instanceMatrix.needsUpdate = true;
      }
    },
    dispose: () => {
      for (const mesh of meshes) {
        mesh.removeFromParent();
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) m.dispose();
        mesh.dispose?.();
      }
    },
  };
};

/** Proxy returned for a model that has no template or no meshes: every call is a no-op. */
export const NULL_CROWD_PROXY = Object.freeze({
  isNull: true,
  cap: 0,
  meshes: [],
  count: 0,
  alloc: () => -1,
  set: () => {},
  hide: () => {},
  free: () => {},
});

/**
 * @param {{graphics?:{add?:Function}|null, assets?:object|null, root?:THREE.Object3D|null}} opts
 *   Meshes go through `graphics.add(mesh, {shadows:false})`, else under `root`.
 */
export const createCrowd = ({ graphics = null, assets = null, root = null } = {}) => {
  const proxies = new Map();
  const uniforms = { uCrowdTime: { value: 0 } };
  const add = (mesh) => {
    if (graphics?.add) graphics.add(mesh, { shadows: false });
    else root?.add(mesh);
  };

  /** One proxy per model id; `cap` applies on first creation only. */
  const proxy = (modelId, cap = DEFAULT_CAP) => {
    if (proxies.has(modelId)) return proxies.get(modelId);
    const template =
      assets?.template && (!assets.has || assets.has('models', modelId))
        ? assets.template('models', modelId)
        : null;
    const scene = template?.isObject3D ? template : template?.scene;
    const parts = scene?.isObject3D ? collectParts(scene) : [];
    const size = Math.max(1, Math.floor(Number(cap) || DEFAULT_CAP));
    const made = parts.length ? createProxy(parts, size, add, uniforms) : NULL_CROWD_PROXY;
    proxies.set(modelId, made);
    return made;
  };

  return {
    proxy,
    frameUpdate: (dt = 0) => {
      uniforms.uCrowdTime.value += Number.isFinite(dt) ? dt : 0;
      for (const p of proxies.values()) p.flush?.();
    },
    stats: () => {
      const out = {};
      for (const [id, p] of proxies) out[id] = { live: p.count, cap: p.cap };
      return out;
    },
    dispose: () => {
      for (const p of proxies.values()) p.dispose?.();
      proxies.clear();
    },
  };
};
