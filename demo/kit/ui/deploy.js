import { allows } from '../squads/posts.js';
import { companyName, label, put } from './common.js';

/**
 * `deploy` (modal): assign companies to posts. Model `{ companies, posts }`; each company
 * row offers the posts that allow it and have room. Action `assign {id, post}` →
 * `assign {company, post}`.
 */

export const model = (K) => {
  const list = K.squads?.list?.() ?? [];
  const posts = Object.entries(K.T.posts || {}).map(([id, p]) => {
    const used = list.filter((c) => c.post === id).length;
    return { id, name: label(K, p.nameKey, id), used, cap: p.cap ?? null };
  });
  const companies = list.map((c) => ({
    id: c.id,
    name: companyName(K, c),
    post: c.post,
    alive: K.squads.alive(c),
    options: Object.entries(K.T.posts || {})
      .filter(([id, p]) => id !== c.post && allows(K, p, c))
      .filter(([id]) => {
        const p = posts.find((x) => x.id === id);
        return p.cap == null || p.used < p.cap;
      })
      .map(([id]) => id),
  }));
  return { companies, posts };
};

export const actions = {
  assign: (p) => (p?.id && p?.post ? ['assign', { company: p.id, post: p.post }] : null),
  close: () => ['ui:close', { widget: 'deploy' }],
};

export const widget = (K) => ({
  id: 'deploy',
  slot: 'modal',
  modal: true,
  captures: true,
  keys: { KeyG: 'close', KeyE: 'close' },
  build(host, ui) {
    const panel = put(host, ui.kit.panel({ title: label(K, 'deployTitle', 'Deploy') }));
    const rows = ui.kit.list();
    panel.body.appendChild?.(rows.el);
    return {
      update(m) {
        if (!m) return;
        const name = (id) => m.posts.find((p) => p.id === id)?.name ?? id;
        rows.update({
          rows: [
            ...m.companies.map((c) => ({
              id: c.id,
              cells: [c.name, `${c.alive}`, c.post ? name(c.post) : '-'],
              actions: c.options.map((post) => ({
                action: 'assign',
                label: name(post),
                payload: { post },
              })),
            })),
            {
              id: 'deploy',
              cells: [],
              actions: [{ action: 'close', label: label(K, 'close', 'Close'), primary: true }],
            },
          ],
        });
      },
      dispose: () => [rows, panel].forEach((p) => p.dispose()),
    };
  },
});
