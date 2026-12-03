import { label } from './common.js';

/**
 * `daybar` (top): phase, night/wave n of total, gold and seconds left. The objective is the
 * HUD banner's (`view.objective`), so the daybar does not repeat it.
 * Model `{ phase, n, of, gold, left }`; no actions.
 */

export const model = (K) => {
  const phase = K.flow?.phase ?? 'start_menu';
  return {
    phase: label(K, `phase_${phase}`, phase),
    n: K.flow?.n ?? 0,
    of: K.flow?.total ?? 0,
    gold: K.econ ? Math.floor(K.econ.gold) : null,
    left: Math.ceil(K.flow?.left ?? 0),
  };
};

export const actions = {};

export const widget = (K) => ({
  id: 'daybar',
  slot: 'top',
  build(host, ui) {
    const { el } = ui.kit;
    const root = el('div', 'afx-kit-daybar afx-glass', host);
    const phase = el('b', '', root, '');
    const night = el('span', '', root, '');
    const left = el('span', '', root, '');
    const gold = el('span', 'afx-ui-price', root, '');
    return {
      update(m) {
        if (!m) return;
        phase.textContent = String(m.phase ?? '');
        night.textContent = m.of ? `${m.n}/${m.of}` : '';
        left.textContent = m.left > 0 ? `${m.left}s` : '';
        gold.textContent = m.gold == null ? '' : `${m.gold}${ui.S?.goldUnit ?? 'g'}`;
      },
      dispose: () => root.remove?.(),
    };
  },
});
