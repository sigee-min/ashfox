import { flatDist } from '../util/math.js';
import { label, r2 } from './common.js';

/**
 * `bars` (world): at most 24 screen bars `{ x, y, frac, tag }` over damaged allies and
 * props nearest the camera focus, placed with `svc.project`, plus a `boss` bar
 * `{ frac, name }` for the first live boss. Frame-side read only; no actions.
 */

export const MAX_BARS = 24;

const live = (e) => e && !e.dead && e.alive !== false;
const fracOf = (e) => (e.maxHp > 0 ? Math.max(0, Math.min(1, e.hp / e.maxHp)) : 1);

const lift = (e, h) => ({ x: e.position.x, y: (e.position.y ?? 0) + h, z: e.position.z });

export const model = (K) => {
  const pf = K.units?.player?.faction;
  const focus = K.focus ?? { x: 0, z: 0 };
  const cand = [];
  let boss = null;
  for (const e of K.store.with('unit')) {
    if (!live(e) || e.isPlayer) continue;
    if (!boss && (e.boss || e.unit?.spec?.boss)) {
      boss = { frac: r2(fracOf(e)), name: label(K, e.unit?.nameKey, e.unit?.arch ?? '') };
    }
    if (pf != null && e.faction === pf && fracOf(e) < 1) cand.push({ e, tag: 'ally', h: 2.2 });
  }
  for (const p of K.props?.list?.() ?? []) {
    if (live(p) && p.position && p.maxHp > 0 && fracOf(p) < 1)
      cand.push({ e: p, tag: 'prop', h: 2.6 });
  }
  cand.sort((a, b) => flatDist(a.e.position, focus) - flatDist(b.e.position, focus));
  const project = K.svc.project ?? (() => null);
  const bars = [];
  for (const c of cand) {
    if (bars.length >= MAX_BARS) break;
    const s = project(lift(c.e, c.h));
    if (!s || s.visible === false) continue;
    bars.push({ x: Math.round(s.x), y: Math.round(s.y), frac: r2(fracOf(c.e)), tag: c.tag });
  }
  return { bars, boss };
};

export const actions = {};

export const widget = () => ({
  id: 'bars',
  slot: 'world',
  // Not `heavy`: world-anchored bars follow the camera every frame (≤ 24, hash-diffed).
  build(host, ui) {
    const pool = [];
    const bossRoot = ui.kit.el('div', 'afx-kit-boss', host);
    const boss = ui.kit.meter();
    bossRoot.appendChild?.(boss.el);
    bossRoot.hidden = true;
    return {
      update(m) {
        const list = m?.bars ?? [];
        while (pool.length < list.length) {
          const b = ui.kit.bar();
          host.appendChild?.(b.el);
          pool.push(b);
        }
        pool.forEach((b, i) => {
          const d = list[i];
          b.update(
            d ? { value: d.frac, max: 1, x: d.x, y: d.y, visible: true } : { visible: false },
          );
        });
        bossRoot.hidden = !m?.boss;
        if (m?.boss) boss.update({ value: m.boss.frac * 100, max: 100, label: m.boss.name });
      },
      dispose: () => {
        pool.forEach((b) => b.dispose());
        boss.dispose();
        bossRoot.remove?.();
      },
    };
  },
});
