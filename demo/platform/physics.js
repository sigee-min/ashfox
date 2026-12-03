/**
 * Rapier physics facade for the landing viewer's game platform.
 *
 * The Rapier bundle (`platform/rapierEntry.js`, built to `dist/landing/physics.js`) is loaded
 * lazily as its own script and published on `globalThis.AshfoxRapier`; Node tests set that
 * global directly. Everything here is plain JS so the game can run headless.
 */

export const LAYER = Object.freeze({
  TERRAIN: 1,
  STATIC: 2,
  CHARACTER: 4,
  PROJECTILE: 8,
  DEBRIS: 16,
  TRIGGER: 32,
  CORPSE: 64,
});

export const ALL = 0xffff;

/** Packs a membership mask and a filter mask into Rapier interaction groups. */
export const groups = (member, filter) => (((member & 0xffff) << 16) | (filter & 0xffff)) >>> 0;

let rapierPromise = null;

const injectScript = (href) =>
  new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('Rapier bundle is not loaded and no document is available'));
      return;
    }
    const script = document.createElement('script');
    script.src = href;
    script.async = true;
    script.dataset.ashfoxRapier = '';
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      reject(new Error(`Failed to load physics bundle ${href}`));
    };
    document.head.appendChild(script);
  });

/** Loads (once) and initialises Rapier. A failed load clears the cache so it can be retried. */
export const loadRapier = (href) => {
  if (rapierPromise) return rapierPromise;
  rapierPromise = (async () => {
    if (!globalThis.AshfoxRapier) {
      if (!href) throw new Error('loadRapier requires the physics bundle href');
      await injectScript(href);
    }
    const RAPIER = globalThis.AshfoxRapier;
    if (!RAPIER) throw new Error('Physics bundle did not register globalThis.AshfoxRapier');
    await RAPIER.init();
    return RAPIER;
  })();
  rapierPromise.catch(() => {
    rapierPromise = null;
  });
  return rapierPromise;
};

const toVec = (v) => (Array.isArray(v) ? { x: v[0], y: v[1], z: v[2] } : v);
const yawQuat = (yaw) => ({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) });
const IDENTITY = Object.freeze({ x: 0, y: 0, z: 0, w: 1 });
const MOVE_BLOCKERS = LAYER.TERRAIN | LAYER.STATIC | LAYER.CHARACTER;
const isCollider = (o) => typeof o?.parent === 'function' && typeof o?.isSensor === 'function';
const isBody = (o) => typeof o?.numColliders === 'function';
const STAT_KEYS = ['kccMoves', 'rays', 'overlaps'];

/**
 * Deterministic query counters. The live counters are folded into `last` (the window that
 * ended at this physics step) and `peak` (max window since `resetPeak()`), then zeroed, at
 * the start of every `step()`. `groundHeight` counts as one ray.
 */
const createStats = () => {
  const zero = () => ({ kccMoves: 0, rays: 0, overlaps: 0 });
  const stats = { ...zero(), last: zero(), peak: zero() };
  stats.roll = () => {
    for (const key of STAT_KEYS) {
      stats.last[key] = stats[key];
      if (stats[key] > stats.peak[key]) stats.peak[key] = stats[key];
      stats[key] = 0;
    }
  };
  stats.resetPeak = () => {
    Object.assign(stats.peak, zero());
  };
  Object.defineProperty(stats, 'roll', { enumerable: false });
  Object.defineProperty(stats, 'resetPeak', { enumerable: false });
  return stats;
};

const shapeDesc = (R, shape) => {
  switch (shape?.type) {
    case 'box':
      return R.ColliderDesc.cuboid(shape.half[0], shape.half[1], shape.half[2]);
    case 'ball':
      return R.ColliderDesc.ball(shape.r);
    case 'capsule':
      return R.ColliderDesc.capsule(shape.halfHeight, shape.r);
    default:
      throw new Error(`Unknown physics shape ${shape?.type}`);
  }
};

const configureController = (controller) => {
  controller.setUp({ x: 0, y: 1, z: 0 });
  controller.setSlideEnabled(true);
  controller.enableAutostep(0.45, 0.2, false);
  controller.enableSnapToGround(0.35);
  controller.setMaxSlopeClimbAngle((50 * Math.PI) / 180);
  controller.setMinSlopeSlideAngle((35 * Math.PI) / 180);
};

/**
 * Creates a physics world. Returned bodies are raw Rapier objects; entity data is bound to
 * colliders through `bind`/`dataOf` (keyed by the float collider handle, never by index).
 */
export const createPhysics = (R, { gravity = -9.81 } = {}) => {
  const world = new R.World({ x: 0, y: gravity, z: 0 });
  const events = new R.EventQueue(true);
  const dataByCollider = new Map();
  const characters = new Map();
  const pending = [];
  const stats = createStats();
  let disposed = false;

  const bind = (collider, data) => {
    if (collider) dataByCollider.set(collider.handle, data ?? null);
    return collider;
  };
  const dataOf = (collider) => (collider ? (dataByCollider.get(collider.handle) ?? null) : null);
  const ref = (collider) => ({
    collider,
    body: collider?.parent() ?? null,
    data: dataOf(collider),
  });

  const step = (dt) => {
    stats.roll();
    world.timestep = dt;
    world.step(events);
    events.drainCollisionEvents((h1, h2, started) => {
      const a = world.getCollider(h1);
      const b = world.getCollider(h2);
      if (a && b) pending.push({ a: ref(a), b: ref(b), started });
    });
  };

  const drainCollisions = (fn) => {
    const batch = pending.splice(0, pending.length);
    for (const { a, b, started } of batch) fn(a, b, started);
    return batch.length;
  };

  const addStaticBox = ({ center, half, yaw = 0, layer = LAYER.STATIC, data = null }) => {
    const desc = R.ColliderDesc.cuboid(half[0], half[1], half[2])
      .setTranslation(center[0], center[1], center[2])
      .setRotation(yawQuat(yaw))
      .setCollisionGroups(groups(layer, ALL));
    return bind(world.createCollider(desc), data);
  };

  /** `heights` is column-major: heights[col*(nrows+1)+row]; rows run along Z, cols along X. */
  const addHeightfield = ({ nrows, ncols, heights, scale, center, data = null }) => {
    if (heights.length !== (nrows + 1) * (ncols + 1)) {
      throw new Error(`Heightfield expects ${(nrows + 1) * (ncols + 1)} heights`);
    }
    const desc = R.ColliderDesc.heightfield(nrows, ncols, heights, scale)
      .setTranslation(center[0], center[1], center[2])
      .setCollisionGroups(groups(LAYER.TERRAIN, ALL));
    return bind(world.createCollider(desc), data ?? { kind: 'terrain' });
  };

  const addDynamicBody = ({
    position,
    rotation = null,
    shape,
    density = 1,
    layer = LAYER.DEBRIS,
    collidesWith = ALL,
    ccd = false,
    linvel = null,
    angvel = null,
    data = null,
    events: wantsEvents = false,
    linearDamping = 0.1,
    angularDamping = 0.2,
    friction = 0.7,
    restitution = 0.1,
  }) => {
    const p = toVec(position);
    const bodyDesc = R.RigidBodyDesc.dynamic()
      .setTranslation(p.x, p.y, p.z)
      .setRotation(rotation || IDENTITY)
      .setLinearDamping(linearDamping)
      .setAngularDamping(angularDamping)
      .setCcdEnabled(ccd);
    if (linvel) {
      const v = toVec(linvel);
      bodyDesc.setLinvel(v.x, v.y, v.z);
    }
    if (angvel) bodyDesc.setAngvel(toVec(angvel));
    const body = world.createRigidBody(bodyDesc);
    const desc = shapeDesc(R, shape)
      .setDensity(density)
      .setFriction(friction)
      .setRestitution(restitution)
      .setCollisionGroups(groups(layer, collidesWith));
    if (wantsEvents) desc.setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
    const collider = bind(world.createCollider(desc, body), data);
    body.userData = data;
    return { body, collider };
  };

  /** Kinematic character with its origin at the feet. `moveMask` limits what blocks walking. */
  const addKinematicCapsule = ({
    position,
    radius,
    height,
    layer = LAYER.CHARACTER,
    collidesWith = MOVE_BLOCKERS | LAYER.PROJECTILE | LAYER.TRIGGER,
    moveMask = null,
    data = null,
  }) => {
    const p = toVec(position);
    const r = Math.max(0.05, radius);
    const halfHeight = Math.max(0.01, height / 2 - r);
    const body = world.createRigidBody(
      R.RigidBodyDesc.kinematicPositionBased().setTranslation(p.x, p.y, p.z),
    );
    const desc = R.ColliderDesc.capsule(halfHeight, r)
      .setTranslation(0, halfHeight + r, 0)
      .setCollisionGroups(groups(layer, collidesWith));
    const collider = bind(world.createCollider(desc, body), data);
    body.userData = data;
    const controller = world.createCharacterController(0.02);
    configureController(controller);
    const mask = moveMask ?? collidesWith & MOVE_BLOCKERS;
    const handle = { body, collider, controller, moveGroups: groups(layer, mask) };
    characters.set(body.handle, handle);
    return handle;
  };

  const moveCharacter = (handle, desired) => {
    stats.kccMoves += 1;
    const { body, collider, controller } = handle;
    controller.computeColliderMovement(
      collider,
      toVec(desired),
      R.QueryFilterFlags.EXCLUDE_SENSORS,
      handle.moveGroups,
    );
    const m = controller.computedMovement();
    const p = body.translation();
    body.setNextKinematicTranslation({ x: p.x + m.x, y: p.y + m.y, z: p.z + m.z });
    const hits = [];
    for (let i = 0; i < controller.numComputedCollisions(); i++) {
      const c = controller.computedCollision(i);
      if (c?.collider) hits.push({ data: dataOf(c.collider), normal: c.normal1 });
    }
    return { moved: { x: m.x, y: m.y, z: m.z }, grounded: controller.computedGrounded(), hits };
  };

  /** Teleports a character (or any body) without sweeping. */
  const teleport = (handleOrBody, position) => {
    const body = handleOrBody?.body ?? handleOrBody;
    const p = toVec(position);
    if (body.isKinematic()) body.setNextKinematicTranslation(p);
    body.setTranslation(p, true);
  };

  const forgetBody = (body) => {
    for (let i = 0; i < body.numColliders(); i++) dataByCollider.delete(body.collider(i).handle);
    const ch = characters.get(body.handle);
    if (ch) {
      world.removeCharacterController(ch.controller);
      characters.delete(body.handle);
    }
  };

  const remove = (handleOrBody) => {
    if (disposed || !handleOrBody) return;
    let body = handleOrBody.body ?? null;
    let collider = handleOrBody.collider ?? null;
    if (isBody(handleOrBody)) body = handleOrBody;
    else if (isCollider(handleOrBody)) collider = handleOrBody;
    if (!body && collider) body = collider.parent();
    if (body) {
      if (!world.getRigidBody(body.handle)) return;
      forgetBody(body);
      world.removeRigidBody(body);
      return;
    }
    if (collider && world.getCollider(collider.handle)) {
      dataByCollider.delete(collider.handle);
      world.removeCollider(collider, true);
    }
  };

  const excludeOf = (exclude) => {
    if (!exclude) return { collider: undefined, body: undefined };
    if (isBody(exclude)) return { collider: undefined, body: exclude };
    if (isCollider(exclude)) return { collider: exclude, body: undefined };
    return { collider: exclude.collider ?? undefined, body: exclude.body ?? undefined };
  };

  const raycast = (from, dir, maxDist, { mask = ALL, exclude = null, solid = true } = {}) => {
    stats.rays += 1;
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    if (!(len > 1e-9)) return null;
    const d = { x: dir[0] / len, y: dir[1] / len, z: dir[2] / len };
    const ray = new R.Ray({ x: from[0], y: from[1], z: from[2] }, d);
    const ex = excludeOf(exclude);
    const hit = world.castRayAndGetNormal(
      ray,
      maxDist,
      solid,
      R.QueryFilterFlags.EXCLUDE_SENSORS,
      groups(ALL, mask),
      ex.collider,
      ex.body,
    );
    if (!hit) return null;
    const t = hit.toi;
    return {
      point: [from[0] + d.x * t, from[1] + d.y * t, from[2] + d.z * t],
      normal: [hit.normal.x, hit.normal.y, hit.normal.z],
      dist: t,
      data: dataOf(hit.collider),
      collider: hit.collider,
    };
  };

  const groundHeight = (x, z) => {
    const hit = raycast([x, 500, z], [0, -1, 0], 1000, { mask: LAYER.TERRAIN | LAYER.STATIC });
    return hit ? hit.point[1] : null;
  };

  // Rapier 0.12 drops every hit from intersectionsWithShape when EXCLUDE_SENSORS is passed
  // (verified), so sensors are filtered in the callback instead.
  const overlapSphere = (center, r, mask = ALL) => {
    stats.overlaps += 1;
    const out = [];
    world.intersectionsWithShape(
      toVec(center),
      IDENTITY,
      new R.Ball(r),
      (collider) => {
        if (!collider.isSensor()) out.push(ref(collider));
        return true;
      },
      undefined,
      groups(ALL, mask),
    );
    return out;
  };

  /**
   * Radial impulse with linear falloff on dynamic bodies inside `radius`. With `massScale` the
   * `impulse` is a velocity change (impulse * mass); otherwise it is a raw impulse in N*s.
   */
  const explode = ({
    center,
    radius,
    impulse,
    upBias = 0.35,
    mask = LAYER.DEBRIS | LAYER.CORPSE | LAYER.PROJECTILE,
    massScale = false,
  }) => {
    const c = toVec(center);
    const seen = new Set();
    const affected = [];
    for (const hit of overlapSphere(center, radius, mask)) {
      const body = hit.body;
      if (!body || !body.isDynamic() || seen.has(body.handle)) continue;
      seen.add(body.handle);
      const t = body.translation();
      let dx = t.x - c.x;
      let dy = t.y - c.y;
      let dz = t.z - c.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 1e-6) {
        dx /= dist;
        dy /= dist;
        dz /= dist;
      } else {
        dx = 0;
        dy = 1;
        dz = 0;
      }
      dy += upBias;
      const n = Math.hypot(dx, dy, dz) || 1;
      const falloff = Math.max(0, 1 - dist / radius);
      const mag = impulse * falloff * (massScale ? body.mass() : 1);
      const imp = { x: (dx / n) * mag, y: (dy / n) * mag, z: (dz / n) * mag };
      const at = { x: t.x - (dx / n) * 0.2, y: t.y + 0.1, z: t.z - (dz / n) * 0.2 };
      body.applyImpulseAtPoint(imp, at, true);
      affected.push({ ...hit, dist, impulse: [imp.x, imp.y, imp.z] });
    }
    return affected;
  };

  const updateQueries = () => world.updateSceneQueries();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    pending.length = 0;
    dataByCollider.clear();
    characters.clear();
    events.free();
    world.free();
  };

  return {
    R,
    world,
    events,
    LAYER,
    stats,
    resetPeak: () => stats.resetPeak(),
    step,
    drainCollisions,
    bind,
    dataOf,
    addStaticBox,
    addHeightfield,
    addDynamicBody,
    addKinematicCapsule,
    moveCharacter,
    teleport,
    remove,
    raycast,
    groundHeight,
    overlapSphere,
    explode,
    updateQueries,
    dispose,
  };
};
