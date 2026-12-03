import * as THREE from 'three';
import { LAYER } from '../../../platform/physics.js';
import { TUNE } from './tune.js';
import { groundAt, interest, loopVfx, makeRig, sound, templateOf, vfx } from './util.js';
import { spawnDebris } from './remains.js';

/**
 * Palisade defences: wall sections are entities with hit points and static box colliders.
 * A destroyed section loses its collider and bursts into dynamic stakes; ladders leaning on
 * it topple with it. Banners and braziers are static dressing with colliders.
 */

const WALL_TINT = 0x6b4a2e;

const sharedStake = (S) => {
  if (S.shared.stake) return S.shared.stake;
  let color = WALL_TINT;
  templateOf(S, 'models', 'palisade_wall')?.scene?.traverse((o) => {
    if (color !== WALL_TINT || !o.isMesh) return;
    const m = Array.isArray(o.material) ? o.material[0] : o.material;
    if (m?.color) color = m.color.getHex();
  });
  const half = [0.3, 1.12, 0.14];
  S.shared.stake = {
    half,
    geometry: new THREE.BoxGeometry(half[0] * 2, half[1] * 2, half[2] * 2),
    material: new THREE.MeshStandardMaterial({ color, roughness: 0.9 }),
  };
  return S.shared.stake;
};

const staticProp = (S, id, { x, z, yaw = 0, scale = 1, half, kind = 'prop' }) => {
  const y = groundAt(S, x, z);
  const rig = makeRig(S, id);
  rig.object.position.set(x, y, z);
  rig.object.rotation.y = yaw;
  rig.object.scale.setScalar(scale);
  const e = {
    kind,
    tags: new Set(['prop', 'static']),
    position: new THREE.Vector3(x, y, z),
    yaw,
    rig,
    collider: null,
    dispose() {
      if (e.collider) S.physics.remove(e.collider);
      e.collider = null;
      S.graphics.remove(e.rig.object);
      e.rig.dispose();
      e.vfx?.stop?.();
    },
  };
  if (half) {
    e.collider = S.physics.addStaticBox({
      center: [x, y + half[1], z],
      half,
      yaw,
      layer: LAYER.STATIC,
      data: e,
    });
  }
  return S.game.spawn(e);
};

const createWall = (S, section) => {
  const { scale, width, height, depth, hp } = TUNE.wall;
  const half = [(width * scale) / 2, (height * scale) / 2, (depth * scale) / 2];
  const wall = staticProp(S, 'palisade_wall', { x: section.x, z: section.z, scale, half });
  wall.kind = 'wall';
  wall.tags = new Set(['wall', 'structure', 'defence', 'static']);
  Object.assign(wall, { hp, maxHp: hp, section, broken: false, ladder: null, half });
  return wall;
};

export const createDefences = (S) => {
  const L = S.layout;
  S.walls = L.sections.map((sec) => createWall(S, sec));
  for (const p of L.banners) {
    staticProp(S, 'war_banner', { ...p, scale: 1.3, half: [0.14, 1.65, 0.14] });
  }
  for (const p of L.braziers) {
    const b = staticProp(S, 'siege_brazier', { ...p, scale: 1.2, half: [0.5, 0.6, 0.5] });
    b.vfx = vfx(S, 'hearth_embers', b.position, { lift: 1.22, loop: true, scale: 1.2 });
  }
  for (const x of L.ladderXs) {
    const wall = nearestWall(S, { x, z: L.lineZ });
    if (!wall) continue;
    const ladder = staticProp(S, 'siege_ladder', {
      x: wall.position.x,
      z: L.lineZ + 1,
      scale: 1.4,
      half: [0.45, 1.2, 0.2],
    });
    ladder.rig.object.position.z = L.lineZ + 1.25;
    ladder.rig.object.rotation.x = -0.4;
    wall.ladder = ladder;
  }
  S.breaches = [];
};

/** Openings a walker can pass: the gate plus every breached section. */
export const openings = (S) => {
  const L = S.layout;
  return [{ x: L.lineX, half: L.gateHalf, kind: 'gate' }, ...S.breaches];
};

export const intactWalls = (S) => S.walls.filter((w) => !w.broken);

export const nearestWall = (S, p, maxDist = Infinity) => {
  let best = null;
  let bestD = maxDist;
  for (const w of S.walls) {
    if (w.broken) continue;
    const d = Math.hypot(w.position.x - p.x, w.position.z - p.z);
    if (d < bestD) {
      bestD = d;
      best = w;
    }
  }
  return best;
};

const toppleLadder = (S, ladder, push) => {
  if (!ladder?.alive) return;
  S.physics.remove(ladder.collider);
  ladder.collider = null;
  const holder = new THREE.Group();
  const obj = ladder.rig.object;
  const base = obj.position.clone();
  obj.position.set(0, -1.6, 0);
  obj.rotation.set(0, 0, 0);
  holder.add(obj);
  S.graphics.add(holder);
  const rot = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.4);
  spawnDebris(S, {
    object: holder,
    position: [base.x, base.y + 1.5, base.z - 0.6],
    rotation: { x: rot.x, y: rot.y, z: rot.z, w: rot.w },
    half: [0.38, 1.6, 0.12],
    linvel: [push.x * 0.6, 1.5, push.z * 0.6 + 1],
    angvel: [S.rng.range(1, 3), 0, S.rng.spread(1.5)],
    onDispose: () => holder.removeFromParent(),
  });
  // The rig is now owned by the debris holder; detach it from the prop entity.
  ladder.rig = { object: obj, dispose() {} };
  S.game.despawn(ladder);
};

const burstStakes = (S, wall, blastAt) => {
  const stake = sharedStake(S);
  const p = wall.position;
  const n = 4;
  for (let i = 0; i < n; i += 1) {
    const sx = p.x + (i - (n - 1) / 2) * stake.half[0] * 2.05;
    let linvel;
    if (blastAt) {
      const dx = sx - blastAt.x;
      const dz = p.z - blastAt.z;
      const d = Math.hypot(dx, dz) || 1;
      const speed = S.rng.range(5, 9) * Math.max(0.4, 1 - d / 7);
      linvel = [(dx / d) * speed, S.rng.range(2.5, 5.5), (dz / d) * speed];
    } else {
      linvel = [S.rng.spread(0.6), 0.4, -S.rng.range(1.2, 2.8)];
    }
    const mesh = new THREE.Mesh(stake.geometry, stake.material);
    S.graphics.add(mesh);
    spawnDebris(S, {
      object: mesh,
      position: [sx, p.y + stake.half[1] + 0.05, p.z],
      half: stake.half,
      linvel,
      angvel: [S.rng.spread(5) - (blastAt ? 0 : 2), S.rng.spread(3), S.rng.spread(5)],
      onDispose: () => mesh.removeFromParent(),
    });
  }
};

const breakWall = (S, wall, from, blastAt) => {
  wall.broken = true;
  wall.hp = 0;
  S.physics.remove(wall.collider);
  wall.collider = null;
  const p = wall.position;
  burstStakes(S, wall, blastAt);
  const push = blastAt
    ? { x: Math.sign(p.x - blastAt.x || 1) * 2, z: Math.sign(p.z - blastAt.z || -1) * 3 }
    : { x: 0, z: -1.5 };
  toppleLadder(S, wall.ladder, push);
  wall.ladder = null;
  S.breaches.push({ x: p.x, half: S.layout.sectionWidth / 2 - 0.15, kind: 'breach' });
  S.stats.wallsLost += 1;
  loopVfx(S, 'battle_smoke', p, 7, { scale: 1.5 });
  if (!blastAt) sound(S, 'sword_slash', p, { gain: 0.7, rate: 0.6, minGap: 0.2 });
  interest(S, 'breach', p, 1, null, 5);
  S.game.emit('siege:breach', { wall, from: from || null });
  S.flow?.send('wallDown', wall);
  S.game.despawn(wall);
};

/** Damages a wall section; `blastAt` ({x,z}) throws the stakes away from an explosion. */
export const damageWall = (S, wall, amount, { from = null, blastAt = null } = {}) => {
  if (!wall || wall.broken || !(amount > 0)) return;
  const before = wall.hp;
  wall.hp -= amount;
  const worn = 1 - Math.max(0, wall.hp) / wall.maxHp;
  const lean = from && from.z > wall.position.z ? -1 : 1;
  wall.rig.object.rotation.x = lean * worn * 0.16;
  wall.rig.object.rotation.z = (wall.section.i % 2 ? 1 : -1) * worn * 0.05;
  if (before > wall.maxHp / 2 && wall.hp <= wall.maxHp / 2) {
    interest(S, 'wall', wall.position, 0.55, null, 3);
  }
  if (wall.hp <= 0) breakWall(S, wall, from, blastAt);
};
