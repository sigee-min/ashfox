import { createMachine } from '../../platform/machine.js';
import { interest, sound, vfx } from './act.js';

/**
 * Brain `boss` (contract §6.3): a phase driver over sub-brains. Each phase names a brain
 * id and its cfg; the phase ends on `until` (`hpBelow` fraction, `time` seconds in the
 * phase, or an `event` name) and the next one takes over the entity's machine. Entering a
 * phase detaches the previous one (`K.ai.detach`: state exit, aura, attack token), applies
 * its `status`, plays its `enter` cues and emits `boss:phase {e, phase}`.
 */

export const bossBrain = (raw, K) => {
  const phases = raw.phases ?? [];

  const enterPhase = (e, i) => {
    const ph = phases[i];
    const b = e.boss;
    // Tear down the previous phase (state exit, its aura, its attack token) first.
    if (e.machine) K.ai.detach(e);
    b.i = i;
    b.t = 0;
    b.fired = false;
    b.off?.();
    b.off = null;
    if (ph.until?.event) b.off = K.on(ph.until.event, () => (b.fired = true));
    const def = K.ai.build(ph.brain, { ...(ph.cfg || {}) }, e);
    e.brain.def = def;
    e.machine = createMachine(def, e);
    def.attach?.(e);
    if (ph.status) K.status?.apply?.(e, ph.status, { src: e });
    const en = ph.enter;
    if (en) {
      if (en.vfx) vfx(K, en.vfx, e.position, { scale: 1.4 });
      if (en.sound) sound(K, en.sound, e.position, { gain: 0.8, rate: 1 });
      if (en.toast) K.svc.hud.toast?.(K.S?.[en.toast] ?? en.toast, 2600);
      if (Array.isArray(en.intent)) K.intent(en.intent[0], en.intent[1] ?? null);
      interest(K, 'boss', e.position, 1, e, 4);
    }
    K.emit('boss:phase', { e, phase: ph.id ?? String(i) });
  };

  const ended = (e, ph) => {
    const u = ph.until;
    if (!u) return false;
    const b = e.boss;
    if (u.hpBelow !== undefined && e.maxHp > 0 && e.hp / e.maxHp < u.hpBelow) return true;
    if (u.time !== undefined && b.t >= u.time) return true;
    return Boolean(u.event && b.fired);
  };

  return {
    id: 'boss',
    initial: 'idle',
    states: { idle: {} },
    attach(e) {
      e.boss = { i: 0, t: 0, fired: false, off: null };
      e.brain.think = (ent, dt) => {
        const b = ent.boss;
        b.t += dt;
        const ph = phases[b.i];
        if (ph && b.i < phases.length - 1 && ended(ent, ph)) enterPhase(ent, b.i + 1);
      };
      e.brain.drop = () => {
        e.boss?.off?.();
        if (e.boss) e.boss.off = null;
      };
      if (phases.length) enterPhase(e, 0);
    },
  };
};
