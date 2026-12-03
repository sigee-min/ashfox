import test from 'node:test';
import assert from 'node:assert/strict';
import { STRINGS } from './strings.js';
import { LAYOUT } from './layout.js';
import { BASE_UNITS } from './units.js';
import { HOST_UNITS } from './host.js';
import { ABILITIES, SHOTS, STATUS } from './abilities.js';
import { COMPANIES, POSTS } from './squads.js';
import { ECONOMY, SHOP, PERKS, PROPS } from './economy.js';
import { WAVES } from './nights.js';
import { FLOW } from './flow.js';

/** Package tests for the Sellswords tables (the kit conformance runs in games.test.mjs). */

const UNITS = { ...BASE_UNITS, ...HOST_UNITS };

const keysDeep = (v, out = []) => {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (/(nameKey|toast|warn)$/.test(k) && typeof x === 'string') out.push(x);
      keysDeep(x, out);
    }
  }
  return out;
};

test('strings: en and ko carry the same keys, all non-empty', () => {
  const en = Object.keys(STRINGS.en).sort();
  assert.deepEqual(Object.keys(STRINGS.ko).sort(), en);
  for (const lang of ['en', 'ko']) {
    for (const k of en) assert.ok(String(STRINGS[lang][k]).length, `${lang}.${k}`);
  }
});

test('strings: every name and toast key the tables use exists', () => {
  const tables = [UNITS, COMPANIES, POSTS, SHOP, PERKS, WAVES, FLOW, ABILITIES];
  for (const key of keysDeep(tables)) {
    if (key.startsWith('toast') || key.startsWith('unit') || /^(co|post|item|perk)/.test(key)) {
      assert.ok(key in STRINGS.en, key);
    }
  }
});

test('companies hire known units, posts name known groups', () => {
  for (const [id, c] of Object.entries(COMPANIES)) assert.ok(UNITS[c.unit], `${id}: ${c.unit}`);
  for (const [id, p] of Object.entries(POSTS)) {
    if (p.group) assert.ok(LAYOUT.groups[p.group.replace(/^layout\./, '')], `${id}: ${p.group}`);
  }
  for (const id of [...SHOP.fixed, ...Object.keys(SHOP.pool)]) assert.ok(COMPANIES[id], id);
});

test('layout: the gate posts stand in the gate gap, inside the palisade', () => {
  const slots = LAYOUT.groups.postGate;
  // Three ranks of four: the gate post takes up to three companies (POSTS.gate.cap).
  assert.equal(slots.length, 12);
  const half = LAYOUT.barriers.palisade.line.gateHalf;
  for (const id of slots) {
    const p = LAYOUT.points[id];
    assert.equal(p.from, 'line');
    const [dx, , dz] = p.offset;
    assert.ok(Math.abs(dx) + 0.45 < half, `${id} x ${dx} is within the gap`);
    assert.ok(dz < 0, `${id} is inside the palisade`);
  }
});

test('units: abilities, shots and statuses resolve', () => {
  for (const [id, u] of Object.entries(UNITS)) {
    for (const ab of u.abilities ?? []) assert.ok(ABILITIES[ab], `${id}: ${ab}`);
    const shot = u.brain?.shot;
    if (shot) assert.ok(SHOTS[shot], `${id}: ${shot}`);
    if (u.extends) assert.ok(UNITS[u.extends], `${id} extends ${u.extends}`);
  }
  for (const [id, ab] of Object.entries(ABILITIES)) {
    const st = ab.status?.id ?? ab.buff?.status;
    if (st) assert.ok(STATUS[st], `${id}: ${st}`);
  }
  for (const p of Object.values(PROPS)) {
    if (p.slow) assert.ok(STATUS[p.slow], p.slow);
  }
});

test('campaign: five nights, rising budgets, the ram and the warlord on the last', () => {
  assert.equal(FLOW.total, 5);
  const nights = WAVES.sets.night;
  assert.equal(nights.length, 5);
  for (let i = 1; i < nights.length; i += 1) assert.ok(nights[i].budget > nights[i - 1].budget);
  assert.equal(ECONOMY.bounty.length, 5);
  const last = JSON.stringify(nights[4]);
  assert.match(last, /siege_ram/);
  assert.match(last, /event:sellsw:warlord/);
  assert.match(JSON.stringify(WAVES), /goblin_warlord/);
});

test('deterministic: no wall clock or Math.random in the tables', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const dir = new URL('.', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    assert.doesNotMatch(src, /\bMath\.random\b|\bDate\.now\b|performance\.now/, f);
  }
});
