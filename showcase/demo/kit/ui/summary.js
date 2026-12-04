import { label } from './common.js';

/**
 * `summary`: the campaign summary end menu, registered with `hud.registerMenu('summary')`.
 * `model(K)` is the stat rows (book counters plus nights, companies and gold); `menu(K)`
 * returns the `{ render, buttons }` spec. Menu verbs (`restart`, `quit`) stay with the
 * session.
 */

const ORDER = ['kills', 'slain', 'dealt', 'taken', 'spawned', 'raided', 'wallsLost', 'alliesLost'];

const fmtTime = (s) => {
  const t = Math.max(0, Math.floor(Number(s) || 0));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

export const rowsOf = (K, stats = {}, time) => {
  const rows = [];
  // Nights survived (the book counter), not the night reached.
  const n = stats.nightsSurvived ?? K.book?.stats?.nightsSurvived ?? K.flow?.n ?? 0;
  const total = K.flow?.total ?? 0;
  if (total) rows.push({ label: label(K, 'summaryNights', 'Nights'), value: `${n}/${total}` });
  for (const key of ORDER) {
    if (stats[key] != null)
      rows.push({ label: label(K, `stat_${key}`, key), value: Math.round(stats[key]) });
  }
  const all = K.squads?.all?.() ?? [];
  if (all.length) {
    const kept = all.filter((c) => !c.lost).length;
    rows.push({ label: label(K, 'summaryCompanies', 'Companies'), value: `${kept}/${all.length}` });
  }
  if (K.econ) rows.push({ label: label(K, 'summaryGold', 'Gold earned'), value: K.econ.earned });
  rows.push({ label: label(K, 'stat_time', 'Time'), value: fmtTime(time ?? stats.time) });
  return rows;
};

export const model = (K) => ({ rows: rowsOf(K, K.book?.stats ?? {}, K.game?.time) });

export const actions = {};

export const menu = (K) => ({
  // The session card already shows the eyebrow and the victory/defeat title.
  render(card, data, S, ui) {
    const table = ui.kit.statTable();
    card.appendChild?.(table.el);
    table.update({ rows: rowsOf(K, data?.stats ?? {}, data?.time) });
  },
  buttons: [
    { key: 'playAgain', action: 'restart', primary: true },
    { key: 'quit', action: 'quit' },
  ],
});

/** The summary is a menu, not a mounted widget. */
export const widget = () => null;
