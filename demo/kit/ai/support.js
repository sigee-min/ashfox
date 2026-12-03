import { flatDist } from '../util/math.js';
import {
  crossed,
  done,
  idle,
  nearestFoe,
  play,
  seek,
  start,
  tick,
  turnTo,
  move,
  walk,
} from './act.js';
import { reactOf, staggerState } from './melee.js';
import { homeOf } from './target.js';

/**
 * Brain `support` (contract §6.3): stays `keepBack` metres away from the nearest foe near
 * its allies (or its home), and on its clocks casts a `heal` on the most hurt ally in
 * radius or a `buff` status on allies in radius; an `aura` status is registered once.
 * Every choice iterates id-ordered ally lists, so it is deterministic.
 */

const DEF = { keepBack: 6, release: 0.4, follow: 30 };

export const supportBrain = (raw, K) => {
  const cfg = { ...DEF, ...raw };
  const alliesOf = (e) => {
    const out = [];
    for (const a of K.store.with('unit'))
      if (a !== e && !a.dead && a.faction === e.faction) out.push(a);
    return out;
  };

  /** The most hurt ally below the heal threshold in radius (ties → lower id). */
  const hurtAlly = (e) => {
    const h = cfg.heal;
    let best = null;
    let bestF = h.below ?? 0.7;
    for (const a of [e, ...alliesOf(e)]) {
      if (!(a.maxHp > 0) || flatDist(a.position, e.position) > (h.radius ?? 8)) continue;
      const f = a.hp / a.maxHp;
      if (f < bestF) {
        bestF = f;
        best = a;
      }
    }
    return best;
  };

  const buffTargets = (e) =>
    alliesOf(e).filter((a) => flatDist(a.position, e.position) <= (cfg.buff.radius ?? 8));

  /** Anchor to stay near: home for squad members, else the nearest ally in `follow` m. */
  const anchorOf = (e) => {
    if (e.member) return homeOf(e);
    let best = null;
    let bestD = cfg.follow;
    for (const a of alliesOf(e)) {
      if (a.unit?.spec?.brain?.id === 'support') continue;
      const d = flatDist(a.position, e.position);
      if (d < bestD) {
        bestD = d;
        best = a.position;
      }
    }
    return best ?? cfg.goal ?? e.post;
  };

  const position = {
    enter(e) {
      play(K, e, 'idle', {});
    },
    update(e, dt, m) {
      if (cfg.heal && (e.healT -= dt) <= 0) {
        e.healT = cfg.heal.every ?? 5;
        const who = hurtAlly(e);
        if (who) return void m.go('cast', { kind: 'heal', who });
      }
      if (cfg.buff && (e.buffT -= dt) <= 0) {
        e.buffT = cfg.buff.every ?? 7;
        if (buffTargets(e).length) return void m.go('cast', { kind: 'buff' });
      }
      const foe = nearestFoe(K, e, cfg.keepBack);
      if (foe) {
        const d = flatDist(e.position, foe.position) || 1;
        const away = {
          x: e.position.x + ((e.position.x - foe.position.x) / d) * 3,
          z: e.position.z + ((e.position.z - foe.position.z) / d) * 3,
        };
        const v = seek(K, e, away, e.speed, { stopAt: 0.1 });
        turnTo(K, e, foe.position, 6, dt);
        move(K, e, v.x, v.z, dt);
        return;
      }
      const at = anchorOf(e);
      if (at && flatDist(e.position, at) > 3) walk(K, e, at, e.speed, dt, { rate: 8, stopAt: 2.5 });
      else idle(K, e, dt);
    },
  };

  const cast = {
    enter(e, m, job) {
      e.job = job;
      e.jobDone = false;
      start(K, e, 'cast', { rate: 1 });
    },
    update(e, dt, m) {
      idle(K, e, dt);
      const job = e.job;
      if (job?.who?.alive) turnTo(K, e, job.who.position, 8, dt);
      const span = tick(K, e, dt);
      if (!e.jobDone && (crossed(cfg.release, span) || done(K, e))) {
        e.jobDone = true;
        if (job?.kind === 'heal' && job.who?.alive && !job.who.dead) {
          K.health?.heal?.(job.who, cfg.heal.amount ?? 20, e);
        } else if (job?.kind === 'buff') {
          for (const a of buffTargets(e)) K.status?.apply?.(a, cfg.buff.status, { src: e });
        }
        K.emit('ai:support', { e, kind: job?.kind ?? null, who: job?.who ?? null });
      }
      if (done(K, e)) m.go('position');
    },
  };

  return {
    id: 'support',
    initial: 'position',
    states: { position, cast, stagger: staggerState(K, 'position'), engage: position },
    busy: ['cast'],
    hurt(e, amount, info, m) {
      const r = reactOf(e);
      if (r.superArmor || amount < r.heavyAt) return;
      m.go('stagger', { heavy: true, time: r.heavyStagger });
    },
    attach(e) {
      e.post ??= { x: e.position.x, z: e.position.z, yaw: e.yaw };
      e.healT = cfg.heal?.every ?? 0;
      e.buffT = cfg.buff?.every ?? 0;
      if (cfg.aura) e.auraOff = K.status?.aura?.(e, { ...cfg.aura, faction: 'own' }) ?? null;
    },
    detach(e) {
      e.auraOff?.();
      e.auraOff = null;
    },
  };
};
