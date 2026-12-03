import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertDeterministic,
  assertNoLeaks,
  assertReplay,
  bootKitGame,
  loadKit,
  loadWorld,
  playGame,
} from './kit.harness.mjs';
import { HOOKS } from './fixtures/hooks.mjs';

/**
 * Conformance for every registered demo game (kit contract §11.3): source lint over
 * platform/kit/games, per-game asset, string and layout checks, then headless runs (smoke,
 * determinism, replay, leaks, budgets, completion, golden). Every game must be built with
 * `defineGame` through `../../kit/index.js`; the §1 import rules apply to every file under
 * games/. `UPDATE_GOLDEN=1` rewrites the golden snapshots under fixtures/golden.
 */

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const demoDir = path.join(here, '..');
const kit = await loadKit('games');
after(kit.cleanup);
const { P } = kit;
const DEFS = P.listGames();
const RUN_SECONDS = Number(process.env.KIT_TEST_SECONDS) || 30;
const UPDATE = process.env.UPDATE_GOLDEN === '1';

// ---------------------------------------------------------------- sources

const walk = (dir) =>
  !existsSync(dir)
    ? []
    : readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)],
      );

const jsFiles = (rel) => walk(path.join(demoDir, rel)).filter((f) => f.endsWith('.js'));
const rel = (abs) => path.relative(demoDir, abs).split(path.sep).join('/');

const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

const importsOf = (src) => {
  const out = [];
  const re =
    /(?:^|\n)\s*(?:import|export)\s[^'";]*?from\s*['"]([^'"]+)['"]|import\s*\(?\s*['"]([^'"]+)['"]/g;
  for (const m of src.matchAll(re)) out.push(m[1] ?? m[2]);
  return out;
};

/** Directory names under games/. */
const gameDirs = () =>
  readdirSync(path.join(demoDir, 'games'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

/** True when games/<dir>/index.js imports the kit entry. */
const importsKit = (dir) => {
  const index = path.join(demoDir, 'games', dir, 'index.js');
  return (
    existsSync(index) &&
    importsOf(stripComments(readFileSync(index, 'utf8'))).includes('../../kit/index.js')
  );
};

const KIT_THREE = new Set([
  'kit/body/render.js',
  'kit/combat/shots.js',
  'kit/body/remains.js',
  'kit/world/props.js',
]);

/** Import rule of §1 for one specifier; returns an error string or null. */
const importError = (file, spec) => {
  const r = rel(file);
  const layer = r.split('/')[0];
  const target = spec.startsWith('.') ? rel(path.resolve(path.dirname(file), spec)) : spec;
  const inDir = (d) => target.startsWith(`${d}/`);
  if (layer === 'platform') {
    if (spec === 'three' || spec.startsWith('three/addons/')) return null;
    if (spec === '@dimforge/rapier3d-compat' && r === 'platform/rapierEntry.js') return null;
    if (inDir('platform') || target === 'cache.js') return null;
    if (target === 'worldAtmosphere.js' && r === 'platform/sky.js') return null;
    return `platform may not import ${spec}`;
  }
  if (layer === 'kit') {
    if (spec === 'three' || spec.startsWith('three/')) {
      return KIT_THREE.has(r) ? null : `three is only allowed in ${[...KIT_THREE].join(', ')}`;
    }
    return inDir('platform') || inDir('kit') ? null : `kit may not import ${spec}`;
  }
  if (r === 'games/index.js') return /^games\/[^/]+\/index\.js$/.test(target) ? null : spec;
  const dir = r.split('/')[1];
  if (target === 'kit/index.js' || inDir(`games/${dir}`)) return null;
  return `games may only import ../../kit/index.js and siblings, not ${spec}`;
};

const TIME_RE = /\b(Date\.now|performance\.now)\b/;

test('lint: layering, file limits and banned calls', () => {
  const problems = [];
  for (const d of gameDirs()) {
    if (!importsKit(d)) problems.push(`games/${d}/index.js: must import ../../kit/index.js`);
  }
  const files = [...jsFiles('platform'), ...jsFiles('kit'), ...jsFiles('games')];
  for (const file of files) {
    const r = rel(file);
    const src = readFileSync(file, 'utf8');
    const lines = src.split('\n').length - (src.endsWith('\n') ? 1 : 0);
    if (lines > 600) problems.push(`${r}: ${lines} lines (max 600)`);
    if (path.basename(file).length > 20) problems.push(`${r}: filename over 20 characters`);
    const code = stripComments(src);
    for (const spec of importsOf(code)) {
      const err = importError(file, spec);
      if (err) problems.push(`${r}: ${err}`);
    }
    if (r.startsWith('platform/')) continue;
    if (/\bMath\.random\b/.test(code)) problems.push(`${r}: Math.random`);
    if (TIME_RE.test(code) && r !== 'kit/present/probe.js') problems.push(`${r}: wall clock`);
    if (r.startsWith('kit/') && /\b(document|window)\./.test(code)) problems.push(`${r}: DOM`);
    if (r.startsWith('kit/') && r !== 'kit/runtime.js' && /\bgame\.query\(/.test(code)) {
      problems.push(`${r}: game.query in the kit (use the grid or the store)`);
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

// ---------------------------------------------------------------- per game: static checks

const metaOf = (id) => {
  for (const dir of gameDirs()) {
    const file = path.join(demoDir, 'games', dir, 'meta.json');
    if (!existsSync(file)) continue;
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    if (meta.id === id) return { dir, meta };
  }
  return null;
};

const catalogIds = () => {
  const ids = (file, key) =>
    new Set(require(`../../scripts/landing/catalog/${file}.js`)[key].map((e) => e.id));
  return {
    models: ids('models', 'MODEL_ENTRIES'),
    vfx: ids('vfx', 'VFX_ENTRIES'),
    sounds: ids('sounds', 'SOUND_ENTRIES'),
    structures: ids('structures', 'STRUCTURE_ENTRIES'),
  };
};

const KINDS = ['models', 'vfx', 'sounds'];
const VAR_RE = /\{(\w+)\}/g;
const varsOf = (s) => [...String(s).matchAll(VAR_RE)].map((m) => m[1]).sort();

/** Optional `test` block of a game, with defaults. */
const testCfg = (def) => ({
  smokeSeconds: 30,
  bot: 'bot',
  completeBy: 400,
  ...(def.spec?.test ?? {}),
});

const memo = new Map();
/** Memoised run (keyed by id and options) so blocks can share long runs. */
const cachedPlay = async (id, opts) => {
  const key = JSON.stringify([id, opts]);
  if (!memo.has(key)) memo.set(key, await playGame(kit, id, opts));
  return memo.get(key);
};

const BASE_KEYS = ['hp', 'hpMax', 'stamina', 'staminaMax', 'wave', 'waves', 'enemies', 'allies'];

for (const def of DEFS) {
  const { id } = def;
  const cfg = testCfg(def);
  const seed = def.seed ?? 1;

  test(`${id}: meta.json, assets and strings`, () => {
    const found = metaOf(id);
    assert.ok(found, `${id} has a meta.json`);
    const { meta } = found;
    assert.equal(meta.world, def.world, 'meta world matches the def');
    const cat = catalogIds();
    for (const kind of KINDS) {
      for (const asset of meta.assets?.[kind] ?? []) {
        assert.ok(cat[kind].has(asset), `required ${kind} ${asset} exists in catalog/${kind}.js`);
      }
    }
    const S = def.strings ?? {};
    assert.ok(S.en && S.ko, 'en and ko strings');
    const en = Object.keys(S.en).sort();
    assert.deepEqual(Object.keys(S.ko).sort(), en, 'en/ko key parity');
    for (const key of en) {
      assert.deepEqual(varsOf(S.ko[key]), varsOf(S.en[key]), `{var} parity of ${key}`);
    }
  });

  test(`${id}: refs, anchors and layout totality`, async () => {
    assert.ok(def.spec, `${id} is built with defineGame (def.spec)`);
    const { meta } = metaOf(id);
    const refs = (P.collectRefs ?? P.KIT?.collectRefs)?.(def.spec);
    assert.ok(refs, 'kit/lint.js collectRefs is available');
    for (const kind of KINDS) {
      const declared = new Set([
        ...(meta.assets?.[kind] ?? []),
        ...(meta.assets?.optional?.[kind] ?? []),
      ]);
      const ex = meta.assets?.extra;
      const extra = new Set(Array.isArray(ex) ? ex : (ex?.[kind] ?? []));
      for (const r of refs[kind] ?? []) assert.ok(declared.has(r), `${kind} ${r} is in meta.json`);
      for (const d of meta.assets?.[kind] ?? []) {
        assert.ok(refs[kind]?.has(d) || extra.has(d), `meta ${kind} ${d} is referenced`);
      }
    }
    for (const key of refs.strings ?? []) assert.ok(key in def.strings.en, `string ${key} exists`);
    const layout = def.spec.layout ?? {};
    for (const [name, a] of Object.entries(layout.anchors ?? {})) {
      const fb = a.fallback;
      assert.ok(fb && Number.isFinite(fb.x) && Number.isFinite(fb.z), `anchor ${name} fallback`);
    }
    assert.ok(P.resolveLayout, 'kit/world/layout.js resolveLayout is available');
    const W = await loadWorld(def.world);
    for (const anchors of [null, W.anchors(P)]) {
      const L = P.resolveLayout(layout, { anchors });
      const bad = P.nonFinite?.(L) ?? [];
      assert.deepEqual(bad, [], `layout is finite (${anchors ? 'fixture' : 'no'} anchors)`);
    }
    if (process.env.KIT_LINT_VERBOSE) {
      const known = new Set([...Object.values(HOOKS).flatMap((h) => h.cues.map((c) => c.clip))]);
      const unknown = [...(refs.clips ?? [])].filter((c) => !known.has(c));
      if (unknown.length) console.log(`# ${id}: clips without fixture hooks: ${unknown}`);
    }
  });

  test(`${id}: smoke (idle ${cfg.smokeSeconds} s)`, async () => {
    const H = await bootKitGame(P, kit.RAPIER, { id, seed });
    let spawns = 0;
    H.game.on('unit:spawn', () => (spawns += 1));
    try {
      const R = H.run({ seconds: cfg.smokeSeconds });
      assert.equal(H.errors(), 0, 'no listener, timer or system errors');
      assert.equal(R.nonFinite, 0, 'no non-finite positions');
      const spawned = spawns || R.stats?.spawned || 0;
      assert.ok(spawned >= 1 || R.peak.units >= 1, 'units were spawned');
      assert.ok(R.view, 'the game has a HUD view');
      for (const key of BASE_KEYS) assert.equal(typeof R.view[key], 'number', `view.${key}`);
    } finally {
      H.dispose();
    }
  });

  test(`${id}: determinism`, async () => {
    const opts = { seed, bot: cfg.bot, seconds: RUN_SECONDS };
    const a = await assertDeterministic(kit, id, opts);
    memo.set(JSON.stringify([id, opts]), a);
    const b = await cachedPlay(id, { ...opts, seed: seed + 1 });
    assert.notEqual(b.snapshot.hash, a.snapshot.hash, 'a different seed changes the run');
  });

  test(`${id}: replay from the input log`, async () => {
    await assertReplay(kit, id, { seed, bot: cfg.bot, seconds: RUN_SECONDS });
  });

  test(`${id}: no leaks after dispose`, async () => {
    const H = await bootKitGame(P, kit.RAPIER, { id, seed, bot: cfg.bot });
    H.run({ seconds: 10 });
    assertNoLeaks(H);
  });

  const soak = def.spec?.test?.soak;
  test(`${id}: perf budgets`, { skip: !soak && 'no test.soak' }, async () => {
    const H = await bootKitGame(P, kit.RAPIER, { id, seed, bot: cfg.bot });
    try {
      H.intent('debug:phase', { phase: soak.phase, n: soak.n });
      const R = H.run({ seconds: H.game.time + soak.seconds, every: 30 });
      const perf = def.spec.perf ?? {};
      const map = {
        kccPerStep: 'kccMoves',
        brainsPerStep: 'brains',
        entities: 'entities',
        shotsBody: 'shotsBody',
        alive: 'units',
      };
      for (const [key, counter] of Object.entries(map)) {
        if (perf[key] == null || R.peak[counter] == null) continue;
        assert.ok(
          R.peak[counter] <= perf[key],
          `${counter} peak ${R.peak[counter]} > ${perf[key]}`,
        );
      }
      assert.equal(H.errors(), 0, 'no errors in the soak');
    } finally {
      H.dispose();
    }
  });

  test(`${id}: ${cfg.bot} bot completes within ${cfg.completeBy} s`, async () => {
    const R = await cachedPlay(id, { seed, bot: cfg.bot, seconds: cfg.completeBy });
    assert.equal(R.state, 'ended', `ended (at ${R.time} s, phase ${R.snapshot.phase})`);
    assert.equal(R.nonFinite, 0);
  });

  const goldens = existsSync(path.join(here, 'fixtures/golden'))
    ? readdirSync(path.join(here, 'fixtures/golden')).filter(
        (f) => f.startsWith(`${id}.`) && f.endsWith('.json') && !f.endsWith('.trace.json'),
      )
    : [];
  for (const file of goldens) {
    test(`${id}: golden ${file}`, async () => {
      const abs = path.join(here, 'fixtures/golden', file);
      const golden = JSON.parse(readFileSync(abs, 'utf8'));
      const bot = golden.bot === 'idle' ? null : golden.bot;
      const R = await cachedPlay(id, { seed: golden.seed, bot, seconds: golden.seconds });
      if (UPDATE) {
        writeFileSync(abs, `${JSON.stringify({ ...golden, snapshot: R.snapshot }, null, 2)}\n`);
        return;
      }
      assert.deepEqual(R.snapshot, golden.snapshot, `${file} snapshot`);
    });
  }
}

// ---------------------------------------------------------------- harness self-checks

test('harness: lint import rules on synthetic specifiers', () => {
  const at = (r) => path.join(demoDir, r);
  const ok = [
    ['platform/sky.js', '../worldAtmosphere.js'],
    ['platform/assets.js', '../cache.js'],
    ['kit/body/render.js', 'three'],
    ['kit/ai/melee.js', '../../platform/machine.js'],
    ['games/sellswords/units.js', '../../kit/index.js'],
    ['games/sellswords/index.js', './meta.json'],
    ['games/index.js', './sellswords/index.js'],
  ];
  for (const [file, spec] of ok) assert.equal(importError(at(file), spec), null, `${file} ${spec}`);
  const bad = [
    ['platform/hud.js', '../kit/index.js'],
    ['platform/hud.js', '../worldAtmosphere.js'],
    ['kit/ai/melee.js', 'three'],
    ['kit/ai/melee.js', '../../games/siege/util.js'],
    ['games/sellswords/ram.js', '../../platform/physics.js'],
    ['games/sellswords/ram.js', '../siege/util.js'],
    ['games/sellswords/ram.js', 'three'],
  ];
  for (const [file, spec] of bad) assert.ok(importError(at(file), spec), `${file} ${spec}`);
});

const fakeKit = (companies) => ({
  game: { kit: {}, frame: 0 },
  K: {
    flow: { phase: 'day', n: 1 },
    spec: { tables: { flow: { phases: { day: { until: 'intent:bell' } } } } },
    shop: {
      offers: () => [
        { company: 'militia', price: 90 },
        { company: 'black_bolts', price: 150 },
      ],
    },
    econ: { can: (n) => n <= 200 },
    squads: { list: () => companies },
    T: {
      companies: { militia: { unit: 'footman' }, black_bolts: { unit: 'xbow' } },
      units: { footman: { brain: { id: 'guard' } }, xbow: { brain: { id: 'ranged' } } },
      posts: {
        gate: { cap: 1 },
        west_tower: { cap: 1, allow: ['ranged'] },
        reserve: { follow: 'player', cap: 2 },
      },
    },
  },
});

test('bots: the shopper hires, posts, then rings the bell once per prep phase', async () => {
  const { resolveBot } = await import('./kit.bots.mjs');
  const companies = [];
  const H = fakeKit(companies);
  const bot = resolveBot({ name: 'x', frame: () => null });
  assert.equal(bot.name, 'x');
  assert.equal(resolveBot('bot').name, 'brawler', "'bot' is the brawler alias");
  assert.throws(() => resolveBot('nope'));
  const shopper = resolveBot('shopper');
  const act = () => shopper.frame(H, 0)?.intents?.[0];
  assert.deepEqual(act(), { kind: 'hire', payload: { offer: 0 } }, 'cheapest offer first');
  H.K.shop.offers = () => [];
  companies.push({ id: 'c1', unit: 'xbow', post: null });
  // First allowed post with room, in post order: the crossbows take the gate.
  assert.deepEqual(act(), { kind: 'assign', payload: { company: 'c1', post: 'gate' } });
  companies[0].post = 'gate';
  companies.push({ id: 'c2', unit: 'xbow', post: 'reserve' });
  assert.deepEqual(act(), { kind: 'assign', payload: { company: 'c2', post: 'west_tower' } });
  companies[1].post = 'west_tower';
  // A footman fits nowhere (gate full, towers ranged-only): it stays in reserve, and a
  // later crossbow company is still posted.
  companies.push({ id: 'c3', unit: 'footman', post: 'reserve' });
  H.K.T.posts.east_tower = { cap: 1, allow: ['ranged'] };
  companies.push({ id: 'c4', unit: 'xbow', post: null });
  assert.deepEqual(act(), { kind: 'assign', payload: { company: 'c4', post: 'east_tower' } });
  companies[3].post = 'east_tower';
  assert.deepEqual(act(), { kind: 'bell', payload: {} });
  assert.equal(act(), undefined, 'the bell rings once per night');
  H.game.frame = 1;
  assert.equal(act(), undefined, 'acts every 30 frames only');
});

test('bots: the commander orders a focus on the nearest priority or large foe', async () => {
  const { resolveBot } = await import('./kit.bots.mjs');
  const at = (id, x, z, tags = []) => ({
    id,
    alive: true,
    position: { x, y: 0, z },
    tags: new Set(tags),
  });
  const pl = at(1, 0, 0);
  const foes = [at(5, 3, 0), at(6, 40, 0, ['large']), at(7, 20, 0, ['priority'])];
  const H = {
    game: { kit: {}, frame: 1200 },
    follow: { forward: () => ({ x: 0, z: -1 }), basis: () => ({ x: 1, z: 0 }) },
    K: { units: { player: pl }, factions: { foes: () => foes } },
  };
  const f = resolveBot('commander').frame(H, 0);
  assert.deepEqual(f.intents, [
    { kind: 'order', payload: { company: 'all', kind: 'focus', target: 7 } },
  ]);
  assert.ok(f.move.x > 0.9, 'it still brawls towards the nearest foe');
  H.game.frame = 1201;
  assert.equal(resolveBot('commander').frame(H, 0).intents, undefined);
});
