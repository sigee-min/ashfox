import * as THREE from 'three';
import { createAshfoxRuntime } from '#ashfox-three';
import { PlayerInput } from './dist/sdk/examples/gameplay/view/input';
import { createQuay } from './screen';
import trace from './trace.json';

export async function start(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false });
  const scene = new THREE.Scene(),
    camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10);
  camera.position.z = 1;
  const runtime = createAshfoxRuntime({
    scene,
    manifestUrl: new URL('game/manifest.json', location.href).href,
  });
  const atlas = await runtime.loadSpriteAtlas(),
    ui = createQuay(atlas);
  scene.add(ui.screen.mesh);
  const keys = {
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right',
    Enter: 'accept',
    Space: 'accept',
    Escape: 'back',
  };
  const abort = new AbortController();
  const on = (type, handler) => canvas.addEventListener(type, handler, { signal: abort.signal });
  on('keydown', (e) => {
    if (keys[e.code]) {
      e.preventDefault();
      if (!e.repeat) ui.navigate(keys[e.code]);
    }
    if (e.code === 'KeyM') ui.command('motion', ui.game.reduced ? 'on' : 'off');
  });
  for (const [event, kind] of Object.entries({
    pointermove: 'move',
    pointerdown: 'press',
    pointerup: 'release',
    pointercancel: 'cancel',
    pointerleave: 'move',
  })) {
    on(event, (e) => {
      if (!e.isPrimary) return;
      if (kind === 'press') {
        canvas.focus();
        canvas.setPointerCapture(e.pointerId);
      }
      const r = canvas.getBoundingClientRect();
      ui.pointer(
        kind,
        ((e.clientX - r.left) * canvas.width) / r.width,
        ((e.clientY - r.top) * canvas.height) / r.height,
        e.pointerType === 'touch',
      );
    });
  }
  on('blur', () => ui.command('cancel', ui.game.held));
  on('wheel', (e) => {
    if (ui.active.has('scroll'))
      ui.command('value', 'scroll', ui.game.scroll + Math.sign(e.deltaY) / 8);
  });
  const controller = new PlayerInput();
  controller.bind(
    Object.entries({
      PadSouth: 'accept',
      PadEast: 'back',
      PadDPadUp: 'up',
      PadDPadDown: 'down',
      PadDPadLeft: 'left',
      PadDPadRight: 'right',
    }).map(([control, action]) => ({ control, action })),
  );
  function draw(dt) {
    const pad = navigator.getGamepads()[0];
    if (pad) controller.poll(pad);
    else controller.clear();
    for (const edge of controller.drain()) if (edge.pressed) ui.navigate(edge.action);
    ui.tick(dt, canvas.width, canvas.height);
    renderer.render(scene, camera);
  }
  function dispose() {
    renderer.setAnimationLoop(null);
    abort.abort();
    ui.dispose();
    atlas.texture.dispose();
    runtime.dispose();
    renderer.dispose();
  }
  return { ui, renderer, scene, atlas, draw, dispose };
}
async function run(canvas) {
  const app = await start(canvas);
  app.renderer.setSize(640, 360, false);
  canvas.focus();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  app.ui.command('motion', reduced.matches ? 'off' : 'on');
  const replay = location.search === '?replay';
  let previous = performance.now(),
    elapsed = 0,
    step = 0;
  app.renderer.setAnimationLoop((now) => {
    const dt = Math.max(0, (now - previous) / 1000);
    previous = now;
    elapsed += dt;
    if (replay)
      while (step < trace.length && trace[step][0] <= elapsed * 24) {
        const [, kind, key, value] = trace[step++];
        app.ui.command(kind, key, value);
      }
    app.draw(dt);
    app.ui.events.length = 0;
  });
  window.addEventListener('pagehide', app.dispose, { once: true });
}
const canvas = document.querySelector('#quay');
if (canvas) run(canvas);
