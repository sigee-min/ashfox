import { companyName, label, put } from './common.js';

/** `roster` (left): `{ companies: [{ id, name, alive, size, post, order, rank }] }`. */

export const model = (K) => ({
  companies: (K.squads?.list?.() ?? []).map((c) => ({
    id: c.id,
    name: companyName(K, c),
    alive: K.squads.alive(c),
    size: c.size,
    post: c.post ? label(K, K.T.posts?.[c.post]?.nameKey, c.post) : null,
    order: c.order?.kind ?? 'hold',
    rank: c.rank ?? 0,
  })),
});

export const actions = {};

export const widget = (K) => ({
  id: 'roster',
  slot: 'left',
  build(host, ui) {
    const rows = put(host, ui.kit.list());
    return {
      update(m) {
        rows.update({
          rows: (m?.companies ?? []).map((c) => ({
            id: c.id,
            cells: [
              `${c.name}${c.rank ? ` ${'*'.repeat(c.rank)}` : ''}`,
              `${c.alive}/${c.size}`,
              c.post ?? label(K, 'postReserve', '-'),
              label(K, `order_${c.order}`, c.order),
            ],
          })),
        });
      },
      dispose: () => rows.dispose(),
    };
  },
});
