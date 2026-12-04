/**
 * Platform UI (P2): HUD split parity (hud/hudCss/hudMenu), slots and registered menus,
 * the widget host (modal stack, input arbitration, keys, diffing, throttle, action
 * routing), null widgets, uikit primitives and helpers, and shell projection. Runs on a
 * tiny fake DOM; no jsdom.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fakeDocument, fakeHost, fakeInput } from './platui.dom.mjs';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const platDir = path.join(repoRoot, 'showcase/demo/platform');
const mod = (f) => JSON.stringify(path.join(platDir, f));

const tempDir = mkdtempSync(path.join(tmpdir(), 'ashfox-platui-test-'));
const bundle = (name, contents) => {
  const outfile = path.join(tempDir, `${name}.mjs`);
  buildSync({
    stdin: { contents, resolveDir: repoRoot, loader: 'js' },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    absWorkingDir: repoRoot,
    logLevel: 'error',
  });
  return outfile;
};
const P = await import(
  pathToFileURL(
    bundle(
      'platui',
      `export * from ${mod('hud.js')};
       export * from ${mod('widgets.js')};
       export * from ${mod('uikit.js')};
       export { createMenus, MENU_COPY } from ${mod('hudMenu.js')};
       export { HUD_CSS } from ${mod('hudCss.js')};
       export { projectTo, bindPlayerShell } from ${mod('shell.js')};
       import * as THREE from 'three';
       export { THREE };`,
    ),
  ).href
);
test.after(() => rmSync(tempDir, { recursive: true, force: true }));

const ORIGINAL_HUD_API = [
  'update',
  'toast',
  'hitMarker',
  'damageFlash',
  'kill',
  'showMenu',
  'onAction',
  'dispose',
  'setStrings',
  'setVisible',
];
const SLOT_NAMES = [
  'top',
  'topLeft',
  'topRight',
  'left',
  'right',
  'bottom',
  'bottomLeft',
  'bottomCenter',
  'center',
  'world',
  'modal',
];

// ---------------------------------------------------------------- HUD split
test('hud: null HUD keeps the API and gains slot/registerMenu', () => {
  const hud = P.createHud({ host: null });
  for (const k of [...ORIGINAL_HUD_API, 'slot', 'registerMenu']) {
    assert.equal(typeof hud[k], 'function', `null hud.${k}`);
  }
  assert.equal(hud.slot('modal'), null);
  assert.equal(hud.menu, null);
  hud.registerMenu('summary', { render() {} });
  assert.equal(typeof hud.onAction(() => {}), 'function');
});

test('hud: real HUD API parity, slots, CSS, menus and disposal', () => {
  const { doc, host } = fakeHost();
  const hud = P.createHud({ host, strings: { en: { title: 'Game' } }, lang: 'en' });
  for (const k of [...ORIGINAL_HUD_API, 'slot', 'registerMenu']) {
    assert.equal(typeof hud[k], 'function', `hud.${k}`);
  }
  assert.deepEqual([...P.SLOTS], SLOT_NAMES);
  for (const name of SLOT_NAMES) assert.ok(hud.slot(name)?.classList.contains('afx-slot'), name);
  assert.equal(hud.slot('nope'), null);
  assert.equal(doc.head.children.length, 1, 'style injected once');
  assert.ok(doc.head.children[0].textContent.includes('.afx-s-modal'));
  assert.equal(doc.head.children[0].textContent, P.HUD_CSS);

  hud.update({ hp: 50, hpMax: 100, stamina: 10, wave: 2, waves: 4, enemies: 3, time: 65 });
  hud.toast('hello');
  hud.kill({ killer: 'You', victim: 'Goblin' });
  hud.hitMarker({ kill: true });
  hud.damageFlash(0.5);

  const actions = [];
  hud.onAction((a, kind) => actions.push([a, kind]));
  hud.showMenu('start', { title: 'Thornhold' });
  assert.equal(hud.menu, 'start');
  const card = hud.root.querySelector('.afx-card');
  assert.equal(card.dataset.kind, 'start');
  assert.ok(card.querySelector('.afx-ctl'), 'controls on start');
  const btns = card.querySelectorAll('button');
  assert.deepEqual(
    btns.map((b) => b.dataset.action),
    ['start', 'quit'],
  );
  assert.equal(doc.activeElement, btns[0], 'first button focused');
  btns[0].click();
  assert.deepEqual(actions, [['start', 'start']]);

  hud.showMenu('pause');
  assert.deepEqual(
    hud.root.querySelectorAll('.afx-btn').map((b) => b.dataset.action),
    ['resume', 'restart', 'quit'],
  );
  const pauseBtn = (a) => hud.root.querySelectorAll('.afx-btn').find((b) => b.dataset.action === a);
  assert.equal(hud.focusMenu(1), true, 'the d-pad moves menu focus');
  assert.equal(doc.activeElement, pauseBtn('restart'));
  hud.focusMenu(1);
  assert.equal(doc.activeElement, pauseBtn('quit'), 'Quit is reachable without a mouse');
  hud.focusMenu(1);
  assert.equal(doc.activeElement, pauseBtn('resume'), 'focus wraps');
  hud.showMenu('victory', { stats: { kills: 3, time: 61 } });
  const stats = hud.root.querySelectorAll('.afx-stat');
  assert.equal(stats.length, 2);
  assert.equal(stats[1].textContent, 'Time1:01');
  assert.throws(() => hud.showMenu('bogus'), /Unknown HUD menu bogus/);
  hud.showMenu(null);
  assert.equal(hud.menu, null);

  hud.dispose();
  assert.equal(host.children.length, 0, 'root removed');
  assert.equal(doc.head.children.length, 0, 'style released');
});

test('hud: registered menus render by kind and as an end-menu body', () => {
  const { host } = fakeHost();
  const hud = P.createHud({ host, strings: { en: { summary: 'Campaign', go: 'Onward' } } });
  assert.throws(() => hud.registerMenu('pause', { render() {} }), /session menu/);
  assert.throws(() => hud.registerMenu('x', {}), /render/);
  const seen = [];
  hud.registerMenu('summary', {
    render(card, data, S, ui) {
      seen.push([data.nights, typeof S.quit, typeof ui.kit.statTable]);
      const t = ui.kit.statTable();
      t.update({ rows: [{ label: 'Nights', value: data.nights }] });
      card.appendChild(t.el);
    },
    buttons: [{ key: 'go', action: 'next', primary: true }],
  });
  const actions = [];
  hud.onAction((a, kind) => actions.push([a, kind]));
  // End menu: the session kind stays 'victory', the body comes from 'summary'.
  hud.showMenu('victory', { kind: 'summary', nights: 4 });
  const card = hud.root.querySelector('.afx-card');
  assert.equal(card.dataset.kind, 'victory');
  assert.equal(card.dataset.menu, 'summary');
  assert.deepEqual(seen, [[4, 'string', 'function']]);
  assert.equal(card.querySelector('.afx-stat').textContent, 'Nights4');
  const [btn] = card.querySelectorAll('button');
  assert.equal(btn.textContent, 'Onward');
  btn.click();
  assert.deepEqual(actions, [['next', 'victory']]);
  // A registered kind shown directly.
  hud.registerMenu('dawn', { render: (c, d, S, ui) => ui.el('p', 'x', c, d.text) });
  hud.showMenu('dawn', { text: 'Morning' });
  assert.equal(hud.root.querySelector('.afx-card').dataset.kind, 'dawn');
  assert.equal(hud.root.querySelector('.x').textContent, 'Morning');
  hud.dispose();
});

// ---------------------------------------------------------------- widgets
const boardDef = (log, extra = {}) => ({
  id: 'board',
  slot: 'modal',
  modal: true,
  captures: ['move', 'look', 'attack'],
  keys: { KeyE: 'close', Tab: 'tab' },
  build(el, ui) {
    const grid = ui.kit.cardGrid({ cols: 2 });
    el.appendChild(grid.el);
    return {
      update(m) {
        log.push(m);
        grid.update(m);
      },
      dispose() {
        log.push('disposed');
      },
    };
  },
  ...extra,
});

test('widgets: null widgets record and route the same API', () => {
  const w = P.createNullWidgets();
  const got = [];
  const off = w.onAction((...a) => got.push(a));
  const h = w.mount({ id: 'board', modal: true, pausesGame: true, build() {} });
  w.mount({ id: 'daybar', slot: 'top', build() {} });
  assert.deepEqual(w.mounted, ['board', 'daybar']);
  assert.equal(w.top(), null);
  assert.equal(h.open({ cards: [] }), true);
  assert.equal(w.open('board'), false, 'already open');
  assert.equal(w.top(), 'board');
  assert.equal(w.pausing(), true);
  w.update({ daybar: { gold: 5 } });
  assert.deepEqual(w.models.daybar, { gold: 5 });
  w.emit('board', 'pick', { id: 'a' });
  w.emit('board', 'close');
  assert.deepEqual(got, [
    ['board', 'pick', { id: 'a' }],
    ['board', 'close', undefined],
  ]);
  assert.deepEqual(w.opened, ['board']);
  assert.deepEqual(w.closed, ['board']);
  assert.equal(w.top(), null);
  off();
  w.emit('daybar', 'x');
  assert.equal(got.length, 2);
  assert.throws(() => w.mount({ id: 'bad' }), /build/);
  w.dispose();
});

test('widgets: createWidgets without a real HUD falls back to null widgets', () => {
  const w = P.createWidgets({ hud: P.createHud({ host: null }) });
  assert.ok(Array.isArray(w.mounted), 'null widgets');
});

test('widgets: modal stack, input arbitration, keys and action routing', () => {
  const { host, win, doc } = fakeHost();
  const hud = P.createHud({ host });
  const input = fakeInput();
  const log = [];
  const w = P.createWidgets({ hud, input, now: () => 0 });
  const actions = [];
  w.onAction((...a) => actions.push(a));
  const board = w.mount(boardDef(log));
  const daybar = w.mount({
    id: 'daybar',
    slot: 'top',
    build: (el, ui) => {
      const m = ui.kit.meter();
      el.appendChild(m.el);
      return { update: (model) => m.update(model) };
    },
  });
  const deploy = w.mount({ id: 'deploy', modal: true, build: () => ({ update() {} }) });
  assert.equal(daybar.el.parentNode, hud.slot('top'));
  assert.equal(board.el.parentNode, hud.slot('modal'));
  assert.equal(board.el.hidden, true, 'modal starts closed');
  assert.equal(daybar.isOpen(), true, 'non-modal visible');

  // Opening a modal unlocks and disables gameplay input and marks the HUD.
  assert.equal(w.open('board', { cards: [{ id: 'a', title: 'A' }] }), true);
  assert.equal(w.top(), 'board');
  assert.equal(input.enabled, false);
  assert.equal(input.locked, false);
  assert.ok(hud.root.classList.contains('is-modal'));
  assert.equal(doc.activeElement?.dataset.key, 'a', 'first card focused');
  w.open('deploy');
  assert.equal(w.top(), 'deploy');

  // Esc closes the top modal and stops the session's capture listener behind it.
  let sessionSaw = 0;
  win.addEventListener('keydown', () => (sessionSaw += 1), true);
  let e = win.dispatch('keydown', { code: 'Escape' });
  assert.equal(e.stopped, true);
  assert.equal(sessionSaw, 0);
  assert.equal(w.top(), 'board');
  assert.equal(input.enabled, false, 'still one modal');
  assert.deepEqual(actions.at(-1), ['deploy', 'close', undefined]);

  // Def keys map to actions; a session menu on screen owns keys instead.
  win.dispatch('keydown', { code: 'Tab' });
  assert.deepEqual(actions.at(-1), ['board', 'tab', undefined]);
  hud.showMenu('pause');
  e = win.dispatch('keydown', { code: 'Escape' });
  assert.equal(e.stopped, false, 'pause menu owns Esc');
  assert.equal(w.top(), 'board');
  hud.showMenu(null);
  win.dispatch('keydown', { code: 'KeyQ' });
  assert.equal(w.top(), 'board', 'unmapped key ignored');

  // A card click routes pick(id) through onAction.
  board.el.querySelector('.afx-ui-card').click();
  assert.deepEqual(actions.at(-1), ['board', 'pick', { id: 'a' }]);

  // KeyE → close: the last modal restores input.
  win.dispatch('keydown', { code: 'KeyE' });
  assert.equal(w.top(), null);
  assert.equal(input.enabled, true);
  assert.ok(!hud.root.classList.contains('is-modal'));
  assert.equal(board.el.hidden, true);
  e = win.dispatch('keydown', { code: 'Escape' });
  // Seen by the session: Esc under the pause menu, the unmapped KeyQ and this Esc.
  assert.equal(sessionSaw, 3, 'no modal: Esc reaches the session');

  // Pad: back closes the top modal.
  w.open('board');
  w.pad({ back: true });
  assert.equal(w.top(), null);

  w.dispose();
  assert.equal(hud.slot('modal').children.length, 0);
  assert.equal(hud.slot('top').children.length, 0);
  assert.ok(log.includes('disposed'));
  assert.equal(win.ls.filter((l) => l.type === 'keydown').length, 1, 'host key listener removed');
  hud.dispose();
});

test('widgets: a session menu open while a modal closes keeps input off', () => {
  const { host } = fakeHost();
  const hud = P.createHud({ host });
  const input = fakeInput();
  const w = P.createWidgets({ hud, input });
  w.mount({ id: 'm', modal: true, pausesGame: true, build: () => ({}) });
  w.open('m');
  assert.equal(w.pausing(), true);
  hud.showMenu('victory', {});
  w.close('m');
  assert.equal(input.enabled, false);
  assert.equal(w.pausing(), false);
  w.dispose();
  hud.dispose();
});

test('widgets: update diffs by hash, throttles heavy widgets, defers closed modals', () => {
  const { host } = fakeHost();
  const hud = P.createHud({ host });
  let t = 0;
  const w = P.createWidgets({ hud, input: fakeInput(), now: () => t });
  const light = [];
  const heavy = [];
  const modal = [];
  w.mount({ id: 'light', slot: 'left', build: () => ({ update: (m) => light.push(m) }) });
  w.mount({
    id: 'heavy',
    slot: 'right',
    heavy: true,
    build: () => ({ update: (m) => heavy.push(m) }),
  });
  w.mount(boardDef(modal));
  w.update({ light: { a: 1 }, heavy: { n: 1 }, board: { cards: [] } });
  w.update({ light: { a: 1 }, heavy: { n: 1 } });
  assert.equal(light.length, 1, 'same hash skipped');
  assert.equal(heavy.length, 1);
  assert.equal(modal.length, 0, 'closed modal not updated');
  t = 50;
  w.update({ light: { a: 2 }, heavy: { n: 2 } });
  assert.equal(light.length, 2);
  assert.equal(heavy.length, 1, 'heavy throttled within 100 ms');
  t = 120;
  w.update({});
  assert.deepEqual(heavy.at(-1), { n: 2 }, 'pending heavy model flushed');
  w.open('board');
  assert.deepEqual(modal, [{ cards: [] }], 'pending model applied on open');
  w.dispose();
  hud.dispose();
});

// ---------------------------------------------------------------- uikit
test('uikit: radial, bar and sector helpers', () => {
  assert.equal(P.radialIndex(4, 0, -1), 0, 'up');
  assert.equal(P.radialIndex(4, 1, 0), 1, 'right');
  assert.equal(P.radialIndex(4, 0, 1), 2, 'down');
  assert.equal(P.radialIndex(4, -1, 0), 3, 'left');
  assert.equal(P.radialIndex(4, 0.1, 0.1), -1, 'deadzone');
  assert.equal(P.radialIndex(0, 1, 0), -1);
  const sectors = [
    { id: 'hold' },
    { id: 'charge', disabled: true },
    { id: 'fall' },
    { id: 'rally' },
  ];
  assert.equal(P.radialPick({ sectors, key: 4 }), 'rally');
  assert.equal(P.radialPick({ sectors, key: 2 }), null, 'disabled never picks');
  assert.equal(P.radialPick({ sectors, dx: 0, dy: 3 }), 'fall');
  assert.equal(P.radialPick({ sectors }), null);
  assert.equal(P.barRatio(5, 10), 0.5);
  assert.equal(P.barRatio(20, 10), 1);
  assert.equal(P.barRatio(5, 0), 0);
  assert.equal(P.barRatio(NaN, 10), 0);
  const p = P.sectorPos(1, 4, 10);
  assert.ok(Math.abs(p.x - 10) < 1e-9 && Math.abs(p.y) < 1e-9);
});

test('uikit: primitives render models and emit actions', () => {
  const doc = fakeDocument();
  const out = [];
  const kit = P.createUikit({ doc, emit: (a, p) => out.push([a, p]), S: { hire: 'Hire' } });
  for (const k of [
    'panel',
    'cardGrid',
    'radial',
    'prompt',
    'meter',
    'list',
    'statTable',
    'bar',
    'pips',
  ]) {
    const c = kit[k]();
    assert.ok(c.el && typeof c.update === 'function' && typeof c.dispose === 'function', k);
  }
  const grid = kit.cardGrid({ cols: 3 });
  grid.update({
    cards: [
      { id: 'a', title: 'A', price: 30 },
      { id: 'b', title: 'B', disabled: true },
    ],
    footer: 'f',
  });
  const [a1, b1] = grid.el.querySelectorAll('.afx-ui-card');
  assert.equal(b1.disabled, true);
  grid.update({
    cards: [
      { id: 'b', title: 'B2' },
      { id: 'a', title: 'A' },
    ],
  });
  const [b2, a2] = grid.el.querySelectorAll('.afx-ui-card');
  assert.equal(a2, a1, 'card node reused');
  assert.equal(b2, b1, 'reordered, not rebuilt');
  assert.equal(b2.disabled, false);
  b2.click();
  grid.update({ cards: [{ id: 'a' }] });
  assert.equal(grid.el.querySelectorAll('.afx-ui-card').length, 1);

  const list = kit.list();
  list.update({ rows: [{ id: 'c1', cells: ['Spears', '4/6'], actions: [{ action: 'hire' }] }] });
  const hire = list.el.querySelector('button');
  assert.equal(hire.textContent, 'Hire');
  hire.focus();
  list.update({ rows: [{ id: 'c1', cells: ['Spears', '5/6'], actions: [{ action: 'hire' }] }] });
  assert.equal(doc.activeElement.dataset.key, 'c1:hire', 'focus kept across rebuild');
  doc.activeElement.click();

  const panel = kit.panel({ title: 'Board', tabs: [{ id: 'hire' }, { id: 'perks' }] });
  panel.update({ tab: 'perks' });
  assert.ok(panel.el.querySelectorAll('.afx-ui-tab')[1].classList.contains('is-on'));
  panel.el.querySelectorAll('.afx-ui-tab')[0].click();
  assert.deepEqual(out, [
    ['pick', { id: 'b' }],
    ['hire', { id: 'c1' }],
    ['tab', { id: 'hire' }],
  ]);

  const prompt = kit.prompt();
  assert.equal(prompt.el.hidden, true);
  prompt.update({ key: 'E', text: 'Repair' });
  assert.equal(prompt.el.hidden, false);
  assert.equal(prompt.el.textContent, 'ERepair');

  const radial = kit.radial({ sectors: [{ id: 'a' }, { id: 'b' }] });
  radial.update({ sectors: [{ id: 'a' }, { id: 'b' }], active: 'b' });
  const nodes = radial.el.querySelectorAll('.afx-ui-sector');
  assert.ok(nodes[1].classList.contains('is-on') && !nodes[0].classList.contains('is-on'));

  const pips = kit.pips();
  pips.update({ count: 5, on: 2 });
  assert.equal(pips.el.children.length, 5);
  assert.equal(pips.el.querySelectorAll('.is-on').length, 2);
  pips.update({ count: 3, on: 3 });
  assert.equal(pips.el.children.length, 3);

  const bar = kit.bar();
  bar.update({ value: 1, max: 4, x: 10, y: 20, visible: true });
  assert.equal(bar.el.style.left, '10.0px');
  assert.equal(bar.el.querySelector('.afx-fill').style.transform, 'scaleX(0.2500)');
  bar.update({ visible: false });
  assert.equal(bar.el.hidden, true);
  const meter = kit.meter();
  meter.update({ value: 3.2, max: 8, label: 'Gold' });
  assert.equal(meter.el.textContent, 'Gold4');
  assert.throws(() => P.createUikit({}), /document/);
});

// ---------------------------------------------------------------- shell
test('shell: projectTo maps world points to viewport pixels', () => {
  const cam = new P.THREE.PerspectiveCamera(60, 2, 0.1, 100);
  cam.updateMatrixWorld();
  const dims = { w: 200, h: 100 };
  const c = P.projectTo(cam, dims, { x: 0, y: 0, z: -10 });
  assert.ok(Math.abs(c.x - 100) < 1e-6 && Math.abs(c.y - 50) < 1e-6 && c.visible);
  assert.equal(P.projectTo(cam, dims, [0, 0, 10]).visible, false, 'behind the camera');
  assert.equal(P.projectTo(cam, dims, { x: NaN, y: 0, z: 0 }), null);
  assert.equal(P.projectTo(null, dims, [0, 0, -1]), null);
  // Headless (no window): binding is inert and unbinds cleanly.
  const off = P.bindPlayerShell({}, { host: null, input: {} });
  off();
});

test('session/shell/viewer: P2 static contract', () => {
  const read = (f) => readFileSync(path.join(platDir, f), 'utf8');
  const session = read('session.js');
  assert.ok(session.split('\n').length <= 561, 'session.js at most 561 lines');
  assert.ok(!/const bindPlayerShell/.test(session), 'shell moved out');
  assert.match(session, /bindings: def\.input/);
  assert.match(session, /run\.handle\?\.frame\?\.\(dt\)/);
  assert.match(session, /widgets\.update\(view\.widgets \?\? \{\}\)/);
  for (const f of [
    'hud.js',
    'hudCss.js',
    'hudMenu.js',
    'widgets.js',
    'uikit.js',
    'shell.js',
    'session.js',
  ]) {
    assert.ok(read(f).split('\n').length <= 600, `${f} at most 600 lines`);
    assert.ok(!/Math\.random/.test(read(f)), `${f} has no Math.random`);
  }
  const viewer = readFileSync(path.join(repoRoot, 'scripts/landing/viewer.js'), 'utf8');
  const find = viewer.slice(
    viewer.indexOf('const findGameDef'),
    viewer.indexOf('const bindLegacy'),
  );
  assert.ok(!/world/.test(find.replace(/\/\*\*[\s\S]*?\*\//, '')), 'no world fallback (D12)');
  // The session bundles with its new imports (sky, widgets, shell).
  bundle('session', `export { createGameSession } from ${mod('session.js')};`);
});
