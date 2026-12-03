import { flatDist } from '../util/math.js';
import { crossed, done, idle, interest, play, sound, start, tick, turnTo, walk } from './act.js';
import { gravityOf, solveBallistic } from '../combat/ballistic.js';
import { barrierOf } from './target.js';

/**
 * Brain `sapper` (contract §6.3), the siege SAPPER verbatim: run at the nearest wall (else
 * a foe, else the gate), toss a fused bomb from `tossAt` metres, repeat while bombs last,
 * then flee to the exit and leave. Killed while armed, it drops the lit bomb on the spot.
 */

const DEF = {
  tossAt: 8,
  release: 0.55,
  bombs: 2,
  dropFuse: 1.5,
  shot: 'pipe_bomb',
  propTag: 'wall',
};

export const sapperBrain = (raw, K) => {
  const cfg = { ...DEF, ...raw };
  const B = barrierOf(K, cfg);
  const o = B?.outside ?? 1;
  const shot = () => K.T.shots?.[cfg.shot] ?? {};

  const goalOf = (e) => {
    if (!e.wall?.alive || e.wall.broken)
      e.wall = K.props?.nearest?.(e.position, cfg.propTag) ?? null;
    if (e.wall) return { x: e.wall.position.x, z: e.wall.position.z };
    const t = (K.factions?.foes?.(e) ?? []).find((f) => !f.dead);
    return t ? t.position : (cfg.gate ?? K.focus);
  };

  /** Stand-off point in front of the goal, never closer than 3 m to the line. */
  const standOff = (goal) => {
    if (!B || B.axis === 'x') return { x: goal.x, z: goal.z + 3 * o };
    const z = o > 0 ? Math.max(goal.z + 3, B.at + 3) : Math.min(goal.z - 3, B.at - 3);
    return { x: goal.x, z };
  };

  const run = {
    enter(e) {
      play(K, e, 'run', { rate: 1 });
    },
    update(e, dt, m) {
      const goal = goalOf(e);
      const d = flatDist(e.position, goal);
      if (d < cfg.tossAt && e.bombs > 0) return void m.go('toss', goal);
      const v = walk(K, e, standOff(goal), e.speed, dt, { rate: 10 });
      if (v.dist < 0.5 && d >= cfg.tossAt) m.go('toss', goal);
    },
  };

  const toss = {
    enter(e, m, goal) {
      e.tossAt = { x: goal?.x ?? e.position.x, z: goal?.z ?? e.position.z - 6 * o };
      e.armed = true;
      start(K, e, 'toss', { rate: 1 });
      interest(K, 'sapper', e.position, 0.6, e, 2.5);
    },
    update(e, dt, m) {
      turnTo(K, e, e.tossAt, 10, dt);
      idle(K, e, dt);
      const span = tick(K, e, dt);
      if (crossed(cfg.release, span)) {
        e.armed = false;
        e.bombs -= 1;
        const S = shot();
        const speed = S.speed ?? 22;
        const g = gravityOf(S);
        const from = [e.position.x, e.position.y + 1.8, e.position.z];
        const to = [e.tossAt.x, (e.wallY ?? e.position.y) + 1, e.tossAt.z];
        const sol = solveBallistic(from, to, speed, g, true) || solveBallistic(from, to, speed, g);
        const v = sol?.v || [0, 6, -8 * o];
        K.shots?.fire?.(cfg.shot, e, from, v, cfg.fuse !== undefined ? { fuse: cfg.fuse } : {});
        sound(K, cfg.sfx ?? 'sword_slash', e.position, { gain: 0.2, rate: 1.8 });
      }
      if (done(K, e)) m.go(e.bombs > 0 ? 'run' : 'flee');
    },
  };

  const flee = {
    enter(e) {
      play(K, e, 'run', { rate: 1 });
    },
    update(e, dt) {
      const exit = cfg.exit ?? K.focus;
      const v = walk(K, e, exit, e.speed, dt, { rate: 10 });
      if (v.dist < 3) {
        e.escaped = true;
        K.game.despawn(e);
      }
    },
  };

  return {
    id: 'sapper',
    initial: 'run',
    states: { run, toss, flee },
    busy: ['toss'],
    attach(e) {
      e.bombs ??= cfg.bombs;
      e.armed = false;
      interest(K, 'sapper', e.position, 0.5, e, 3);
    },
    death(e) {
      if (!e.armed) return;
      const p = e.position;
      K.shots?.fire?.(cfg.shot, e, [p.x, p.y + 0.6, p.z], [0, 1.5, 0], {
        fuse: cfg.dropFuse,
        contact: false,
      });
    },
  };
};
