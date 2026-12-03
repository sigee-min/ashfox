import { fmt } from '../util/text.js';
import { label, put } from './common.js';

/**
 * `board` (modal): the day hire board with `hire`, `fortify` and `perks` tabs.
 * Model `{ tabs, tab, offers, items, perks, gold, reroll }`; card ids are `offer:<i>`,
 * `item:<id>` and `perk:<id>`. Actions: `pick {id}` → `hire {offer}` / `buy {item}` /
 * `perk {id}`; `reroll` → `reroll`; `tab {id}` is view state kept by the ui registry.
 */

export const TABS = Object.freeze(['hire', 'fortify', 'perks']);

const can = (K, cost) => K.econ?.can?.(cost) ?? true;

export const model = (K) => {
  const shop = K.shop;
  const offers = (shop?.offers?.() ?? []).map((o) => ({
    id: `offer:${o.i}`,
    title: label(K, o.nameKey, o.company),
    sub: `${o.size} × ${label(K, K.T.units?.[o.unit]?.nameKey, o.unit)}`,
    price: o.price,
    badge: o.sold ? label(K, 'sold', 'sold') : null,
    disabled: Boolean(o.sold) || !can(K, o.price),
  }));
  const items = (shop?.catalog?.() ?? [])
    .filter((it) => it.category !== 'perk')
    .map((it) => ({
      id: `item:${it.id}`,
      title: label(K, it.nameKey, it.id),
      sub: it.max != null ? `${it.bought}/${it.max}` : null,
      price: it.cost,
      disabled: !it.can,
    }));
  const perks = Object.entries(K.T.perks || {}).map(([id, p]) => {
    const owned = Boolean(K.progress?.has?.(id));
    return {
      id: `perk:${id}`,
      title: label(K, p.nameKey, id),
      price: p.cost,
      badge: owned ? label(K, 'owned', 'owned') : null,
      disabled: owned || !can(K, p.cost),
    };
  });
  return {
    tabs: TABS.slice(),
    tab: K.ui?.tab?.('board') ?? 'hire',
    offers,
    items,
    perks,
    gold: K.econ ? Math.floor(K.econ.gold) : 0,
    reroll: shop?.rerollCost ?? 0,
  };
};

export const actions = {
  pick: (p) => {
    const id = String(p?.id ?? '');
    const i = id.indexOf(':');
    const kind = id.slice(0, i);
    const rest = id.slice(i + 1);
    if (kind === 'offer') return ['hire', { offer: Number(rest) }];
    if (kind === 'item') return ['buy', { item: rest }];
    if (kind === 'perk') return ['perk', { id: rest }];
    return null;
  },
  reroll: () => ['reroll', {}],
  close: () => ['ui:close', { widget: 'board' }],
};

const CARDS = { hire: 'offers', fortify: 'items', perks: 'perks' };

export const widget = (K) => ({
  id: 'board',
  slot: 'modal',
  modal: true,
  captures: true,
  // The keys that open the board (B, E at the board) also close it.
  keys: { KeyB: 'close', KeyE: 'close' },
  build(host, ui) {
    const unit = label(K, 'goldUnit', 'g');
    const priced = (cards) =>
      cards.map((c) => (c.price == null ? c : { ...c, price: `${c.price}${unit}` }));
    const panel = put(host, ui.kit.panel({ title: label(K, 'boardTitle', 'Board') }));
    const grid = ui.kit.cardGrid({ cols: 3 });
    const foot = ui.kit.list();
    panel.body.appendChild?.(grid.el);
    panel.body.appendChild?.(foot.el);
    return {
      update(m) {
        if (!m) return;
        panel.update({
          tabs: m.tabs.map((id) => ({ id, label: label(K, `tab_${id}`, id) })),
          tab: m.tab,
        });
        grid.update({
          cards: priced(m[CARDS[m.tab]] ?? []),
          footer: fmt(label(K, 'goldOf', '{n}'), { n: m.gold }),
        });
        foot.update({
          rows: [
            {
              id: 'board',
              cells: [],
              actions: [
                ...(m.tab === 'hire'
                  ? [{ action: 'reroll', label: `${label(K, 'reroll', 'Reroll')} ${m.reroll}` }]
                  : []),
                { action: 'close', label: label(K, 'close', 'Close'), primary: true },
              ],
            },
          ],
        });
      },
      dispose: () => [grid, foot, panel].forEach((p) => p.dispose()),
    };
  },
});
