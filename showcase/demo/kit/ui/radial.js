import { ORDERS } from '../squads/squads.js';
import { companyName, label } from './common.js';

/**
 * `radial` (center): the hold-`command` order wheel. Model `{ open, sectors, active, target }`
 * where `sectors` are the squad orders (`focus` disabled while no foe is near the aim point)
 * and `target` names the company the order goes to (the roster selection, else all). The ui registry drives it frame-side: holding
 * `command` sends `ui:open {widget:'radial'}`, look delta or keys `order1..5` pick a sector,
 * release sends `order {company, kind, at: K.hero.aim()}` then `ui:close`.
 */

export const sectorsOf = (K) => ORDERS.map((id) => ({ id, label: label(K, `order_${id}`, id) }));

export const model = (K) => {
  const st = K.ui?.radial ?? {};
  const c =
    st.company && st.company !== 'reserve' && st.company !== 'all'
      ? K.squads?.get?.(st.company)
      : null;
  const off = new Set(st.disabled ?? []);
  return {
    open: Boolean(st.open),
    sectors: sectorsOf(K).map((s) => (off.has(s.id) ? { ...s, disabled: true } : s)),
    active: st.active ?? null,
    target: c
      ? companyName(K, c)
      : st.company === 'reserve'
        ? label(K, 'reserve', 'reserve')
        : label(K, 'allCompanies', 'all companies'),
  };
};

export const actions = {};

export const widget = (K) => ({
  id: 'radial',
  slot: 'center',
  build(host, ui) {
    const { el } = ui.kit;
    const root = el('div', 'afx-kit-radial', host);
    const wheel = ui.kit.radial({ sectors: sectorsOf(K) });
    root.appendChild?.(wheel.el);
    const target = el('small', '', root, '');
    root.hidden = true;
    return {
      update(m) {
        root.hidden = !m?.open;
        if (!m?.open) return;
        wheel.update({ sectors: m.sectors, active: m.active });
        target.textContent = String(m.target ?? '');
      },
      dispose: () => {
        wheel.dispose();
        root.remove?.();
      },
    };
  },
});
