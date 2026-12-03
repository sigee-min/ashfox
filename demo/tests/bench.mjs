/**
 * Report-only perf probe for viewer games (kit contract §10, §11). Not part of CI: it boots
 * each game headless through the kit harness, optionally forces a phase with the
 * `debug:phase` intent, runs a bot and prints wall time per frame next to the deterministic
 * counter peaks (and the game's `perf` budgets when it declares them).
 *
 *   node demo/tests/bench.mjs [gameId ...] [--seconds 60] [--bot brawler] [--seed 7]
 *                                  [--phase night --n 4]
 */

import { performance } from 'node:perf_hooks';
import { bootKitGame, loadKit } from './kit.harness.mjs';

const parseArgs = (argv) => {
  const opts = { ids: [], seconds: 60, bot: null, seed: null, phase: null, n: 1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[(i += 1)];
    if (a === '--seconds') opts.seconds = Number(next());
    else if (a === '--bot') opts.bot = next();
    else if (a === '--seed') opts.seed = Number(next());
    else if (a === '--phase') opts.phase = next();
    else if (a === '--n') opts.n = Number(next());
    else opts.ids.push(a);
  }
  return opts;
};

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
const ms = (v) => (Number.isFinite(v) ? v.toFixed(2) : '-');

const benchGame = async (kit, def, opts) => {
  const cfg = def.spec?.test ?? {};
  const bot = opts.bot ?? cfg.bot ?? 'brawler';
  const H = await bootKitGame(kit.P, kit.RAPIER, { id: def.id, seed: opts.seed ?? def.seed, bot });
  const phase = opts.phase ?? cfg.soak?.phase;
  if (phase) H.intent('debug:phase', { phase, n: opts.phase ? opts.n : (cfg.soak?.n ?? opts.n) });
  const samples = [];
  let steps = 0;
  const frame = H.frame;
  H.frame = (dt) => {
    const t = performance.now();
    const n = frame(dt);
    samples.push(performance.now() - t);
    steps += n;
    return n;
  };
  try {
    const t0 = performance.now();
    const R = H.run({ seconds: H.game.time + opts.seconds });
    const wall = performance.now() - t0;
    samples.sort((x, y) => x - y);
    return {
      id: def.id,
      bot,
      phase: phase ?? '-',
      simSeconds: H.game.time,
      steps,
      wallMs: wall,
      msPerFrame: wall / Math.max(1, samples.length),
      p95: quantile(samples, 0.95),
      max: samples[samples.length - 1],
      peak: R.peak,
      perf: def.spec?.perf ?? null,
      errors: H.errors(),
      state: H.game.lifecycle.state,
    };
  } finally {
    H.dispose();
  }
};

const report = (r) => {
  console.log(`\n${r.id}  bot=${r.bot} phase=${r.phase} state=${r.state} errors=${r.errors}`);
  console.log(
    `  ${r.steps} steps / ${r.simSeconds.toFixed(1)} s sim in ${(r.wallMs / 1000).toFixed(2)} s` +
      `  ms/frame avg ${ms(r.msPerFrame)} p95 ${ms(r.p95)} max ${ms(r.max)} (target <= 4)`,
  );
  console.log(`  peaks ${JSON.stringify(r.peak)}`);
  if (r.perf) console.log(`  budgets ${JSON.stringify(r.perf)}`);
};

const opts = parseArgs(process.argv.slice(2));
const kit = await loadKit('bench');
try {
  const defs = kit.P.listGames().filter((d) => !opts.ids.length || opts.ids.includes(d.id));
  if (!defs.length) console.log(`no games match ${opts.ids.join(', ')}`);
  for (const def of defs) report(await benchGame(kit, def, opts));
} finally {
  await kit.cleanup();
}
