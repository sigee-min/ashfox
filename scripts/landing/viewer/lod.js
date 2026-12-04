import * as THREE from 'three';

const LOD_NAME_RE = /(?:^|_)LOD([0-2])$/i;
const HYSTERESIS = 0.35;

const isObjectVisible = (obj) => {
  let curr = obj;
  while (curr) {
    if (!curr.visible) return false;
    curr = curr.parent;
  }
  return true;
};

const measureVisibleGeometry = (root) => {
  if (!root) return { triangles: 0, vertices: 0 };
  let triangles = 0;
  let vertices = 0;
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry || !isObjectVisible(obj)) return;
    const pos = obj.geometry.attributes?.position;
    if (!pos) return;
    const count = obj.isInstancedMesh ? obj.count : 1;
    const meshVerts = pos.count * count;
    const meshTris = obj.geometry.index
      ? Math.round((obj.geometry.index.count / 3) * count)
      : Math.round((pos.count / 3) * count);
    vertices += meshVerts;
    triangles += meshTris;
  });
  return { triangles, vertices };
};

const collectLodGroups = (root) => {
  const tiers = new Map();
  if (!root) return tiers;
  root.traverse((obj) => {
    const match = LOD_NAME_RE.exec(obj.name || '');
    if (!match) return;
    const label = `LOD${match[1]}`;
    const list = tiers.get(label) || [];
    list.push(obj);
    tiers.set(label, list);
  });
  return tiers;
};

// World chunks carry their rings in root extras (`ashfox.lod`: distances, bounding sphere,
// hysteresis), measured to the sphere's nearest point; these are the 1 m block-world defaults.
// Settlement structures the viewer stands on their pads keep their own pair.
const CHUNK_TIER_DISTANCES = [96, 192];
const STRUCTURE_TIER_DISTANCES = [80, 200];
const CHUNK_NAME_RE = /^c_-?\d+_-?\d+$/;
const GROUP_HYSTERESIS = 8;

/**
 * Worlds switch detail per LOD group (each chunk, each placed building) by the camera's
 * distance to that group's bounds, instead of one tier for the whole world.
 */
const collectLodGroupSets = (root) => {
  const byParent = new Map();
  root.traverse((obj) => {
    const match = LOD_NAME_RE.exec(obj.name || '');
    if (!match || !obj.parent) return;
    const set = byParent.get(obj.parent) || { tiers: new Map(), active: null };
    const label = `LOD${match[1]}`;
    const list = set.tiers.get(label) || [];
    list.push(obj);
    set.tiers.set(label, list);
    byParent.set(obj.parent, set);
  });
  root.updateMatrixWorld(true);
  const sets = [];
  for (const [parent, set] of byParent) {
    if (set.tiers.size === 0) continue;
    const lod = parent.userData?.ashfox?.lod;
    if (CHUNK_NAME_RE.test(parent.name) && Array.isArray(lod?.boundingSphere)) {
      const [x, y, z, r] = lod.boundingSphere;
      set.sphere = new THREE.Sphere(parent.localToWorld(new THREE.Vector3(x, y, z)), r);
      set.distances = lod.distances?.length >= 3 ? lod.distances.slice(1) : CHUNK_TIER_DISTANCES;
      set.hysteresis = lod.hysteresis ?? GROUP_HYSTERESIS;
    } else {
      set.box = new THREE.Box3().setFromObject(parent);
      set.distances = CHUNK_NAME_RE.test(parent.name)
        ? CHUNK_TIER_DISTANCES
        : STRUCTURE_TIER_DISTANCES;
    }
    sets.push(set);
  }
  return sets;
};

const pickGroupTier = (set, distance) => {
  const [d1, d2] = set.distances;
  const has1 = set.tiers.has('LOD1');
  const has2 = set.tiers.has('LOD2');
  const band = set.hysteresis ?? GROUP_HYSTERESIS;
  const h = (tier) => (set.active === tier ? -band : band);
  if (has2 && distance >= d2 + h('LOD2')) return 'LOD2';
  if (has1 && distance >= d1 + h('LOD1')) return 'LOD1';
  return set.tiers.has('LOD0') ? 'LOD0' : [...set.tiers.keys()].sort()[0];
};

const normalizeMode = (mode) => {
  if (mode === 'auto' || mode == null) return 'auto';
  const upper = String(mode).toUpperCase();
  if (upper === 'LOD0' || upper === '0') return 'LOD0';
  if (upper === 'LOD1' || upper === '1') return 'LOD1';
  if (upper === 'LOD2' || upper === '2') return 'LOD2';
  return 'auto';
};

export const createLodController = () => {
  let modelRoot = null;
  let tiers = new Map();
  let availableLods = [];
  let lodMode = 'auto';
  let activeLod = null;
  let center = new THREE.Vector3();
  let radius = 1;
  let stats = { triangles: 0, vertices: 0 };
  let groupSets = null;

  const showGroupTier = (set, tier) => {
    if (set.active === tier) return false;
    for (const [label, nodes] of set.tiers) {
      for (const node of nodes) node.visible = label === tier;
    }
    set.active = tier;
    return true;
  };

  const updateGroups = (cameraPos, forced) => {
    let changed = false;
    let nearest = Infinity;
    for (const set of groupSets) {
      // Nearest point of the chunk's bounding sphere, as the exporter's rings are measured.
      const distance = set.sphere
        ? Math.max(0, set.sphere.distanceToPoint(cameraPos))
        : set.box.distanceToPoint(cameraPos);
      const tier = forced && set.tiers.has(forced) ? forced : pickGroupTier(set, distance);
      if (showGroupTier(set, tier)) changed = true;
      if (distance < nearest) {
        nearest = distance;
        activeLod = set.active;
      }
    }
    if (changed) stats = measureVisibleGeometry(modelRoot);
    return changed;
  };

  const applyTierVisibility = (targetLabel) => {
    if (!availableLods.length) {
      activeLod = null;
      stats = measureVisibleGeometry(modelRoot);
      return false;
    }
    const resolved = tiers.has(targetLabel) ? targetLabel : availableLods[0];
    const changed = activeLod !== resolved;
    for (const [label, nodes] of tiers.entries()) {
      const visible = label === resolved;
      for (const node of nodes) node.visible = visible;
    }
    activeLod = resolved;
    stats = measureVisibleGeometry(modelRoot);
    return changed;
  };

  const resolveAutoTier = (cameraPos) => {
    if (availableLods.length <= 1) return availableLods[0] || null;
    const ratio = cameraPos.distanceTo(center) / Math.max(radius, 0.001);
    const has1 = tiers.has('LOD1');
    const has2 = tiers.has('LOD2');

    if (activeLod === 'LOD2' && has2) {
      if (ratio >= 8.5 - HYSTERESIS) return 'LOD2';
    } else if (has2 && ratio >= 8.5 + HYSTERESIS) {
      return 'LOD2';
    }

    if (activeLod === 'LOD1' && has1) {
      if (ratio >= 4.2 - HYSTERESIS) return 'LOD1';
    } else if (has1 && ratio >= 4.2 + HYSTERESIS) {
      return 'LOD1';
    }

    return availableLods[0];
  };

  const attachModel = (root, bounds) => {
    modelRoot = root;
    tiers = collectLodGroups(root);
    availableLods = ['LOD0', 'LOD1', 'LOD2'].filter((label) => tiers.has(label));
    center = bounds.getCenter(new THREE.Vector3());
    radius = Math.max(0.25, bounds.getSize(new THREE.Vector3()).length() * 0.5);
    lodMode = 'auto';
    activeLod = null;
    groupSets = root?.userData?.worldMeta ? collectLodGroupSets(root) : null;
    if (groupSets) {
      updateGroups(center.clone().add(new THREE.Vector3(0, radius, 0)), null);
      stats = measureVisibleGeometry(modelRoot);
      return;
    }
    applyTierVisibility(availableLods[0] || null);
  };

  const setLod = (mode) => {
    lodMode = normalizeMode(mode);
    if (!availableLods.length) {
      lodMode = 'auto';
      return getState();
    }
    if (groupSets) {
      updateGroups(lastCameraPos, lodMode === 'auto' ? null : lodMode);
      stats = measureVisibleGeometry(modelRoot);
    } else if (lodMode !== 'auto') {
      applyTierVisibility(lodMode);
    } else {
      applyTierVisibility(availableLods[0]);
    }
    return getState();
  };

  const lastCameraPos = new THREE.Vector3();
  const update = (cameraPos) => {
    lastCameraPos.copy(cameraPos);
    if (groupSets) return lodMode === 'auto' ? updateGroups(cameraPos, null) : false;
    if (lodMode !== 'auto' || availableLods.length <= 1) return false;
    const next = resolveAutoTier(cameraPos);
    if (!next || next === activeLod) return false;
    return applyTierVisibility(next);
  };

  const getState = () => ({
    lodMode,
    activeLod,
    availableLods: [...availableLods],
    triangles: stats.triangles,
    vertices: stats.vertices,
  });

  const reset = () => {
    groupSets = null;
    modelRoot = null;
    tiers = new Map();
    availableLods = [];
    lodMode = 'auto';
    activeLod = null;
    stats = { triangles: 0, vertices: 0 };
  };

  return {
    attachModel,
    setLod,
    update,
    getState,
    reset,
  };
};
