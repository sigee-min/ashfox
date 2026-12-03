import { RAM_KEYS, ramBrain } from './ram.js';
import { EXECS } from './execs.js';
import { buildDefences, rebuild, stateOf } from './defences.js';
import { fmt } from '../../kit/index.js';

/**
 * Thornhold: Sellswords game glue (kit plugins, contract §13.5):
 * - brain `ram`, executors `sw_slam` / `sw_warcry`;
 * - `build`: the palisade, the gate, the camp decor, the interact spots (board, bell, camp,
 *   muster) and the `shotOverride` (a crossbow under `fire_arrows` fires `fire_bolt`);
 * - events: focus orders reach the members, support fx, the siege-ram crew link, the
 *   warlord's arrival (`sellsw:warlord`: the gate falls, the ram dies, the host thins or
 *   time runs on), the rout safety net, the dawn rebuild, toasts and the campaign counters
 *   (`nightsSurvived`, `goldEarned`, `companiesLost`, `veterans`).
 */

const LAST = 5;
const WARLORD_AFTER = 150;
const ROUT_AFTER = [300, 300, 330, 360, 540];
const STALL_AFTER = 45;
const HANGERS = new Set(['support', 'caster', 'ranged']);

const live = (e) => Boolean(e && e.alive !== false && !e.dead);

const toast = (K, key, vars = {}, ms = 2600) => {
  const text = K.S?.[key];
  if (text != null) K.svc.hud.toast?.(fmt(text, vars), ms);
};

const nameOf = (K, c) => K.S?.[c?.nameKey] ?? c?.kind ?? '';

const isNight = (K) => K.flow?.phase === 'night';

/** Emits the warlord's arrival once, on the last night only. */
const callWarlord = (K) => {
  const S = stateOf(K);
  if (S.warlord || !isNight(K) || (K.flow?.n ?? 0) < LAST) return;
  S.warlord = true;
  K.emit('sellsw:warlord', { n: K.flow.n });
};

const spots = (K) => {
  const day = { phase: 'day' };
  const I = K.interact;
  if (!I?.add) return;
  I.add({
    id: 'board',
    at: 'layout.board',
    radius: 3,
    label: 'promptBoard',
    when: day,
    intent: { kind: 'ui:open', payload: { widget: 'board' } },
  });
  I.add({
    id: 'bell',
    at: 'layout.bell',
    radius: 3,
    label: 'promptBell',
    when: day,
    intent: { kind: 'bell', payload: {} },
  });
  for (const id of ['camp', 'muster']) {
    I.add({
      id,
      at: `layout.${id}`,
      radius: 3.5,
      label: 'promptCamp',
      when: day,
      intent: { kind: 'ui:open', payload: { widget: 'deploy' } },
    });
  }
};

/** Crossbows standing in a brazier's `fire_arrows` aura shoot `fire_bolt`. */
const shotOverride = (K) => {
  const shots = K.shots;
  if (!shots?.fire || shots.fire.sellsw) return;
  const fire = shots.fire;
  const wrapped = (id, owner, ...rest) => {
    const lit = id === 'bolt' && owner && K.status?.has?.(owner, 'fire_arrows');
    return fire(lit ? 'fire_bolt' : id, owner, ...rest);
  };
  wrapped.sellsw = true;
  shots.fire = wrapped;
};

/** Day hotkeys: B board, G deploy, N bell (edges from the hero latch). */
const hotkeys = {
  id: 'sellsw_keys',
  phase: 'econ',
  run: (K) => {
    const edge = K.hero?.edge;
    if (!edge || K.flow?.phase !== 'day') return;
    if (edge('board')) K.intent('ui:open', { widget: 'board' });
    if (edge('deploy')) K.intent('ui:open', { widget: 'deploy' });
    if (edge('bell')) K.intent('bell', {});
  },
};

/** Despawns the horde left after a long night (queue empty) so a night always ends. */
const rout = (K, keepBoss) => {
  let n = 0;
  for (const e of K.store.with('unit')) {
    if (!live(e) || e.wave == null || e.faction !== 'horde') continue;
    if (keepBoss && e.boss) continue;
    K.game.despawn(e);
    n += 1;
  }
  if (n) toast(K, 'toastRout', {}, 3000);
  return n;
};

/**
 * Last stand: once the night's queue is spent, goblins that hang back (shamans and
 * drummers with nobody left to support, or any support, caster or archer still alive
 * `STALL_AFTER` seconds later) give up their post and charge the hold with a melee brain,
 * so a night ends in a fight rather than a stand-off.
 */
const lastStand = (K, S) => {
  if ((K.waves?.queued?.() ?? 1) > 0 || !K.ai?.attach) return;
  if (S.emptyAt == null) S.emptyAt = S.nightT;
  const horde = K.store.with('unit').filter((u) => live(u) && u.faction === 'horde');
  if (!horde.length) return;
  const late = S.nightT - S.emptyAt >= STALL_AFTER;
  const onlySupport = horde.every((u) => !u.brain || u.brain.id === 'support');
  if (!late && !onlySupport) return;
  for (const u of horde) {
    if (u.boss || !HANGERS.has(u.brain?.id)) continue;
    if (!late && u.brain.id !== 'support') continue;
    K.ai.attach(u, { id: 'melee', aggro: 40, playerPref: 20, goal: K.L.point('hold') });
  }
};

/**
 * Night clock: the warlord fallbacks, the last stand and the rout safety net. Order 9 runs
 * before the kit flow (10), so a thinned last night calls the warlord in the same step,
 * before flow can see `waves.cleared`.
 */
const nightClock = {
  id: 'sellsw_night',
  phase: 'flow',
  order: 9,
  run: (K, list, dt) => {
    const S = stateOf(K);
    if (!isNight(K) || K.flow?.ended) return;
    S.nightT += dt;
    if (K.game.frame % 60 === 0) lastStand(K, S);
    const n = K.flow.n ?? 1;
    const queued = K.waves?.queued?.() ?? 0;
    if (n >= LAST && !S.warlord) {
      const thin = queued === 0 && (K.waves?.alive?.() ?? 0) <= 4;
      if (S.nightT >= WARLORD_AFTER || thin) callWarlord(K);
    }
    const after = ROUT_AFTER[Math.min(ROUT_AFTER.length, n) - 1];
    if (queued === 0 && S.nightT >= after && (n < LAST || S.warlord)) {
      // On the last night the warlord is never routed: the campaign is won by killing him.
      if (S.routed !== n) {
        S.routed = n;
        rout(K, n >= LAST);
      } else if (S.nightT >= after + 120) rout(K, n >= LAST);
    }
  },
};

const on = {
  'flow:phase': (K, { to, n } = {}) => {
    const S = stateOf(K);
    if (to === 'night') {
      S.nightT = 0;
      S.emptyAt = null;
      S.night = n;
    }
    if (to === 'dawn') {
      K.book?.add?.('nightsSurvived');
      const built = rebuild(K);
      if (built) toast(K, 'toastRebuilt', { n: built }, 3200);
    }
    if (to === 'victory') K.book?.add?.('nightsSurvived');
  },
  'econ:gold': (K, { delta } = {}) => {
    if (delta > 0) K.book?.add?.('goldEarned', delta);
  },
  'squad:hire': (K, { company } = {}) => {
    toast(K, 'toastHired', { name: nameOf(K, company) }, 2200);
    const at = K.L?.has?.('muster') ? K.L.point('muster') : K.focus;
    K.fx?.sound?.(['hire_confirm', 'rally_horn'], at, { gain: 0.6, minGap: 0.3 });
  },
  'squad:lost': (K, { company, reason } = {}) => {
    K.book?.add?.('companiesLost');
    if (reason === 'unpaid') toast(K, 'toastDeserted', { name: nameOf(K, company) }, 3000);
  },
  'progress:rank': (K, { company, rank } = {}) => {
    K.book?.add?.('veterans');
    toast(K, 'toastVeteran', { name: nameOf(K, company), rank }, 2400);
  },
  'squad:order': (K, { company, order } = {}) => {
    if (order?.kind !== 'focus' || !live(order.target)) return;
    for (const m of company?.members ?? []) if (live(m)) K.ai?.focus?.(m, order.target);
  },
  'ai:support': (K, { e, kind, who } = {}) => {
    const at = who?.position ?? e?.position;
    if (!at) return;
    if (kind === 'heal') K.fx?.vfx?.('heal_pulse', at, { scale: 0.9 });
    else if (kind === 'buff') K.fx?.vfx?.('shaman_frenzy', at, { scale: 0.9 });
  },
  'loot:pickup': (K, { by } = {}) => {
    if (!by?.position) return;
    K.fx?.sound?.(['coin_pickup', 'loot_pickup'], by.position, { gain: 0.35, minGap: 0.08 });
    K.fx?.vfx?.('gold_burst', by.position, { scale: 0.6 });
  },
  'unit:spawn': (K, { e, arch } = {}) => {
    const S = stateOf(K);
    if (arch === 'siege_ram') S.lastRam = e;
    if (e?.over?.crewOf && live(S.lastRam)) e.over = { ...e.over, crew: S.lastRam.id };
  },
  'unit:death': (K, { e } = {}) => {
    if (e?.unit?.arch === 'siege_ram') callWarlord(K);
  },
  'prop:broken': (K, { p } = {}) => {
    const S = stateOf(K);
    if (p?.tags?.has?.('gate')) {
      if (!S.gateDown && S.gates.every((g) => g.broken)) {
        S.gateDown = true;
        toast(K, 'toastGateBroken', {}, 3200);
        callWarlord(K);
      }
      return;
    }
    if (p?.tags?.has?.('wall') && K.game.time - S.breachAt > 4) {
      S.breachAt = K.game.time;
      toast(K, 'toastBreach', {}, 2400);
    }
  },
};

export default {
  brains: { ram: ramBrain },
  brainKeys: RAM_KEYS,
  executors: EXECS,
  systems: [hotkeys, nightClock],
  on,
  build(K) {
    stateOf(K);
    buildDefences(K);
    spots(K);
    shotOverride(K);
  },
};
