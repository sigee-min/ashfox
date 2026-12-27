// Harbor trading post. Serve the exported world and UX pack under one root.
import * as THREE from 'three';
import {
  ContainerPair,
  CraftQueue,
  Feedback,
  HoldSelector,
  InputFocus,
  Interactions,
  PlayerInput,
  TextEntry,
  WorldPrompt,
  createAshfoxRuntime,
  placementGhost,
  type AshfoxRegionalWorldHandle,
  type AshfoxSpriteAtlas,
  type GridFrame,
  type GridSlot,
  type GridCommand,
  type CraftCommand,
  type FocusRoute,
  type WorldUse,
  type WorldPlacement,
  type InteractionStep,
} from '../adapters/v185';
type Point = [number, number, number];
interface Harbor {
  eye: Point;
  door: Point;
  cell: Point;
  pivot: Point;
  placement: string;
  leaf: string;
  title: string;
  bank: string[];
  keys: Record<string, string>;
  art: Record<string, string>;
  cost: number;
  delay: number;
  grid: GridFrame;
}
type GridEvent = GridFrame['events'][number];
type Decision = Extract<GridEvent, { kind: 'result' }>;
type Order =
  | ReturnType<ContainerPair['step']>['requests'][number]
  | ReturnType<CraftQueue['step']>['requests'][number];
const chest = { resource: 'chest', generation: 1 },
  bag = { resource: 'bag', generation: 1 };
const actor = { id: 'viewer', generation: 1 };
const rate = 50;

class TradingPost {
  pair = new ContainerPair('stores', bag, chest);
  queue = new CraftQueue('bench');
  slots: GridSlot[];
  events: GridEvent[] = [];
  open = false;
  index = 0;
  craft = false;
  built = false;
  placed = false;
  gathered = false;
  message = '';
  pending: { due: number; order: Order }[] = [];
  constructor(readonly data: Harbor) {
    this.slots = [...data.grid.snapshot];
  }
  show(sequence: number) {
    this.open = true;
    this.pair.reopen('stores' + sequence);
    this.select(this.index);
  }
  select(index: number) {
    this.index = (index + this.slots.length) % this.slots.length;
    this.events.push({ kind: 'focus', control: this.slots[this.index]!.id });
  }
  change(i: number, delta: number) {
    const s = this.slots[i]!,
      quantity = s.quantity + delta;
    this.slots[i] = {
      ...s,
      quantity,
      stack: quantity ? s.id : null,
      endpoint: { ...s.endpoint, revision: s.endpoint.revision + 1 },
    };
  }
  approve(order: Order): Decision['status'] {
    if (order.kind !== 'commit') return 'refused';
    const command: GridCommand | CraftCommand = order.command;
    const [stock, coins, key, hand] = this.slots;
    if (command.kind === 'enqueue') {
      if (order.expectedRevision !== coins!.endpoint.revision) return 'stale';
      if (this.built || !hand!.quantity || coins!.quantity < this.data.cost) return 'refused';
      this.change(1, -this.data.cost);
      this.built = true;
      return 'accepted';
    }
    if (command.kind !== 'transfer' || command.legs.length !== 1) return 'refused';
    const src = order.slot === stock!.id ? 0 : 2;
    const from = src === 0 ? stock! : key!,
      to = this.slots[src + 1]!;
    const leg = command.legs[0]!;
    if (
      order.resource !== from.endpoint.resource ||
      order.generation !== from.endpoint.generation ||
      leg.endpoint.resource !== to.endpoint.resource ||
      leg.endpoint.generation !== to.endpoint.generation ||
      order.expectedRevision !== from.endpoint.revision ||
      leg.endpoint.revision !== to.endpoint.revision
    )
      return 'stale';
    if (
      from.id !== order.slot ||
      leg.endpoint.slot !== to.id ||
      leg.quantity > from.quantity ||
      leg.quantity + to.quantity > to.capacity
    )
      return 'refused';
    this.change(src, -leg.quantity);
    this.change(src + 1, leg.quantity);
    return 'accepted';
  }
  step(tick: number, viewport: GridFrame['viewport']) {
    const receipts: Decision[] = [];
    while (this.pending.length && this.pending[0]!.due <= tick) {
      const { order } = this.pending.shift()!;
      const { view, requestId, resource, generation } = order;
      const status = this.approve(order);
      this.message =
        status === 'refused'
          ? 'Equip the key and collect six coins'
          : status === 'accepted'
            ? 'Order filled'
            : 'Stock changed';
      const receipt: Decision = { kind: 'result', view, requestId, resource, generation, status };
      if (view === 'bench') receipts.push(receipt);
      else this.events.push(receipt);
    }
    const snapshot = this.slots.map((s, i) => ({
      ...s,
      routes: s.routes?.map((r) => ({
        ...r,
        operation: this.slots[i + 1]!.quantity ? ('merge' as const) : ('move' as const),
      })),
    }));
    const grid = this.pair.step(
      { ...this.data.grid, tick, viewport, snapshot, events: this.events },
      this.open ? chest : null,
    );
    this.events = [];
    const index = snapshot.findIndex((s) => s.id === grid.presentation.focus);
    if (index >= 0) this.index = index;
    const wallet = snapshot[1]!;
    const station = {
      endpoint: { ...wallet.endpoint, resource: 'bench', slot: 'queue' },
      jobs: [],
      recipes: [
        {
          id: 'crate',
          counts: [1],
          inputs: [{ id: 'coin', units: this.data.cost, available: wallet.quantity, reserved: 0 }],
        },
      ],
    };
    const queue = this.queue.step(
      tick,
      station,
      tick,
      1,
      receipts,
      this.craft ? { kind: 'enqueue', recipe: 'crate', count: 1 } : undefined,
    );
    this.craft = false;
    for (const order of [...grid.requests, ...queue.requests])
      this.pending.push({ due: tick + this.data.delay, order });
    return grid.presentation;
  }
}
class HarborView {
  readonly input = new PlayerInput();
  readonly focus = new InputFocus('back', 'aim');
  readonly wheel = new HoldSelector('wheel', 8, 0.25, 0.08);
  readonly prompt = new WorldPrompt();
  readonly feedback = new Feedback(rate);
  readonly interactions = new Interactions();
  readonly host: TradingPost;
  readonly bank;
  readonly entry: TextEntry;
  pointer: [number, number] | undefined;
  direction: [number, number] = [0, 0];
  tick = 0;
  time = 0;
  sequence = 1;
  mode = 'Stow';
  pending?: WorldUse;
  verb = '';
  ring = false;
  yaw = 0;
  pitch = -0.38;
  constructor(
    readonly data: Harbor,
    field: HTMLInputElement,
  ) {
    this.host = new TradingPost(data);
    this.entry = new TextEntry(this.focus, 'chat', field);
    this.bank = data.bank.map((action) => ({ action, enabled: true }));
    this.input.bind(
      Object.entries(data.keys).map(([control, action]) => ({
        control,
        action,
        deadZone: control.startsWith('Pad') ? 0.18 : 0,
      })),
    );
    this.focus.push({
      kind: 'hud',
      control: 'hud',
      dismissible: false,
      actions: ['pause', 'wheel', 'chat', 'click', 'use'],
    });
  }
  route(r: FocusRoute) {
    const { owner, event, effect } = r,
      { action, phase } = event,
      press = phase === 'press';
    const { host, focus } = this;
    if (owner === 'chat') {
      const edits: Record<string, 'submit' | 'previous' | 'next'> = {
        chat: 'submit',
        up: 'previous',
        down: 'next',
      };
      const intent = this.entry.route(r, edits[action]);
      if (intent) host.message = intent.text;
      return;
    }
    if (effect === 'pop') {
      if (owner === 'stores') host.open = false;
      if (owner === 'pause' && host.open) host.events.push({ kind: 'resume' });
      return;
    }
    if (owner === 'pause') return;
    if (press && action === 'pause') {
      focus.push({ kind: 'pause', control: 'pause' });
      if (host.open) host.events.push({ kind: 'blur' });
      return;
    }
    if (owner === 'stores') return this.inventory(event);
    this.action(r);
  }
  inventory(event: FocusRoute['event']) {
    const { host } = this;
    const { action, phase } = event;
    const press = phase === 'press';
    if (press && action === 'craft') host.craft = true;
    if (press && (action === 'left' || action === 'right'))
      host.select(host.index + (action === 'left' ? -1 : 1));
    const point = action === 'click' || action === 'split' ? this.pointer : undefined;
    host.events.push({ ...event, point });
  }
  action(r: FocusRoute) {
    const { host, focus } = this;
    const { action, phase } = r.event;
    const choice = this.wheel.update(focus, this.tick, this.direction, this.bank, r)?.action;
    if (choice && choice !== 'wheel') {
      this.mode = choice;
      host.message =
        choice === 'Inspect'
          ? host.slots[1]!.quantity + ' coins   /   ' + (host.built ? 'Crate ready' : 'No crate')
          : choice;
    }
    if (phase !== 'press' || !focus.playing) return;
    if (action === 'chat') this.entry.open('chat');
    if (action === 'use' || action === 'click') {
      const result = this.prompt.commit(focus, (use) => {
        this.pending = use;
        return 'accepted';
      });
      if (result === 'denied') host.message = 'Craft a crate before placing it';
    }
  }
  advance(viewport: GridFrame['viewport']) {
    const { focus, input, host } = this;
    this.tick++;
    const axis = (positive: string, negative: string) =>
      input.axis(positive) - input.axis(negative);
    const x = axis('right', 'left') + input.axis('stickX'),
      y = axis('down', 'up') - input.axis('stickY');
    this.direction =
      x || y
        ? [x, y]
        : this.pointer
          ? [
              (this.pointer[0] - viewport.width / 2) / viewport.scale / 48,
              (this.pointer[1] - viewport.height / 2) / viewport.scale / 48,
            ]
          : [0, 0];
    focus.drain(input, 'local', (r) => this.route(r));
    this.entry.finishFrame();
    this.ring = !!this.wheel.update(focus, this.tick, this.direction, this.bank)?.open;
    const [dx, dy] = focus.finishFrame(input, ['x', 'y']);
    this.yaw -= dx! * 0.002 + focus.axis(input, 'stickX') * 0.04;
    this.pitch = THREE.MathUtils.clamp(
      this.pitch - dy! * 0.002 + focus.axis(input, 'stickY') * 0.04,
      -1.45,
      1.45,
    );
    if (focus.target !== 'pause') this.time++;
    return host.step(this.tick, viewport);
  }
  useWorld(world: AshfoxRegionalWorldHandle, forward: Point) {
    const { data, host, focus, pending } = this;
    const place = this.mode === 'Place' && !host.placed,
      gather = (this.mode === 'Gather' || host.placed) && !host.gathered;
    const verb = place ? 'Place' : gather ? 'Gather' : 'Open';
    const [x, y, z] = data.cell;
    const valid = () =>
      host.built &&
      !host.placed &&
      world.spatial.query({
        origin: [x + 0.5, y + 0.51, z + 0.5],
        probe: { kind: 'box', half: [0.48, 0.49, 0.48] },
        path: { kind: 'overlap' },
        limit: 1,
      }).status === 'miss' &&
      world.spatial.query({
        origin: [x + 0.5, y + 0.51, z + 0.5],
        probe: { kind: 'point' },
        path: { kind: 'cast', direction: [0, -1, 0], travel: 0.55 },
        limit: 1,
      }).status === 'hit';
    const proposal: WorldPlacement | undefined = place
      ? { cell: data.cell, turns: 0, verdict: valid() ? 'valid' : 'denied' }
      : undefined;
    const step: InteractionStep = {
      tick: this.tick,
      views: [{ actor, eye: data.eye, forward, reach: 5, minCosine: 0.65 }],
      bodies: [],
      targets: [
        {
          target: { id: verb, generation: 1 },
          point: place || gather ? [x + 0.5, y + 1, z + 0.5] : data.door,
          prompt: verb,
          leaf:
            verb === 'Open'
              ? {
                  placement: data.placement,
                  id: data.leaf,
                  pivot: data.pivot,
                  axis: [0, 1, 0],
                  motion: 'hinge',
                  initial: 0,
                  closed: 0,
                  open: 90,
                  step: 90,
                  obstruction: 'reverse',
                }
              : undefined,
        },
      ],
      commands: pending ? [pending.command] : [],
      permit: (c) => c.target.id === verb && (!pending?.placement || valid()),
    };
    const result = this.interactions.step(world, step)!;
    if (pending) {
      this.pending = undefined;
      this.sequence++;
      if (result.results[0]?.status === 'accepted') this.accept(verb);
      else host.message = 'Access denied';
    }
    const shown = this.prompt.present(
      focus,
      this.interactions,
      step,
      result.focus.find((f) => f.phase !== 'exit'),
      this.sequence,
      { glyph: 'E', verb, placement: proposal },
    );
    this.verb = shown?.verb ?? '';
    return shown?.placement;
  }
  accept(verb: string) {
    const { host, focus } = this;
    if (verb === 'Open') {
      host.message = '';
      host.show(this.sequence - 1);
      focus.push({ kind: 'modal', control: 'stores' });
    } else if (verb === 'Place') {
      host.placed = true; // Bind the durable block edit here.
      host.message = 'Crate placed';
    } else {
      host.gathered = true;
      this.mode = 'Stow';
      host.change(1, 1);
      this.feedback.pickup(this.tick * 2, this.time, 'Coin', 1);
      this.feedback.hit(this.tick * 2 + 1, this.time, [1, 0], 0.4);
      host.message = 'Gathered';
    }
  }
}

type Paint = ReturnType<TradingPost['step']>;
class Overlay {
  readonly scene = new THREE.Scene();
  readonly screen;
  readonly labels: HTMLSpanElement[] = [];
  readonly boxes: string[] = [];
  count = 0;
  words = 0;
  scale = 1;
  left = 0;
  top = 0;
  constructor(
    readonly parent: HTMLElement,
    atlas: AshfoxSpriteAtlas,
    readonly art: Harbor['art'],
  ) {
    this.screen = atlas.createScreen(24);
    this.scene.add(this.screen.mesh);
  }
  sprite(role: string, x: number, y: number, w: number, h: number) {
    const slot = this.count++,
      scale = this.scale;
    x += this.left;
    y += this.top;
    const key = [role, x, y, w, h, scale].join('/');
    if (this.boxes[slot] === key) return;
    this.boxes[slot] = key;
    this.screen.put(slot, this.art[role]!, { x, y, w, h, scale });
  }
  label(text: string, cx: number, y: number, width: number, gold = false) {
    const s = this.scale;
    const i = this.words++;
    if (!this.labels[i]) this.labels[i] = this.parent.appendChild(document.createElement('span'));
    const node = this.labels[i]!;
    if (node.hidden) node.hidden = false;
    const key = [cx, y, width, gold, this.left, this.top, s].join('/');
    if (node.dataset.layout === key && node.textContent === text) return;
    node.dataset.layout = key;
    node.textContent = text;
    const style = node.style;
    style.cssText =
      'position:absolute;pointer-events:none;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
    style.color = gold ? '#f4d58a' : '#f4f0e3';
    style.font = '600 ' + s * 9 + 'px/' + s * 12 + 'px monospace';
    style.left = (this.left + cx - width / 2) * s + 'px';
    style.top = (this.top + y) * s + 'px';
    style.width = width * s + 'px';
  }
  ribbon(text: string, cx: number, y: number, w: number, gold = false) {
    this.sprite('ribbon', cx - w / 2, y, w, 24);
    this.label(text, cx, y + 6, w - 10, gold);
  }
  inventory(view: HarborView, paint: Paint) {
    const { host, data } = view;
    this.sprite('panel', 12, 10, 296, 160);
    this.label(data.title, 160, 22, 272, true);
    const names = ['Till', 'Purse', 'Locker', 'Hand'];
    paint.controls.forEach((c, i) => {
      const [x, y] = c.bounds;
      this.label(names[i]!, x + 18, y - 14, 58);
      this.sprite('slot', x, y, 36, 36);
      if (c.id === paint.focus) this.sprite('focus', x, y, 36, 36);
      if (c.quantity) this.sprite(i < 2 ? 'wood' : 'tool', x + 10, y + 7, 16, 16);
      this.label(String(c.quantity), x + 18, y + 21, 28, true);
    });
    this.label(
      paint.ghost
        ? 'Holding ' + paint.ghost.quantity + '   /   Select destination'
        : host.pending.length
          ? 'Waiting for confirmation'
          : host.message || 'Arrows to move   /   Space to take',
      160,
      98,
      276,
    );
    this.ribbon(
      host.built
        ? 'Crate ready   /   Esc then hold R'
        : 'C   Craft crate   /   Key + ' + data.cost + ' coins',
      160,
      116,
      238,
      true,
    );
    this.label('F  Split     Q  Quick move     Esc  Close', 160, 146, 274);
  }
  draw(view: HarborView, paint: Paint, v: GridFrame['viewport']) {
    this.count = this.words = 0;
    this.scale = v.scale;
    this.left = v.insets[0] / v.scale;
    this.top = v.insets[1] / v.scale;
    const { focus, host, feedback, time, yaw, bank } = view;
    if (focus.target === 'pause') this.ribbon('Paused   /   Esc to resume', 160, 78, 220, true);
    else if (host.open) this.inventory(view, paint);
    else if (view.ring) {
      bank.forEach(({ action }, i) =>
        this.ribbon(
          (i === view.wheel.selected ? '> ' : '') + action,
          [160, 242, 160, 78][i]!,
          [28, 78, 128, 78][i]!,
          78,
          i === view.wheel.selected,
        ),
      );
      this.sprite('aim', 152, 82, 16, 16);
    } else if (focus.resumeRequired) this.ribbon('Click to aim', 160, 78, 140, true);
    else if (focus.playing) {
      this.sprite('aim', 152, 82, 16, 16);
      if (view.verb)
        this.ribbon('E   ' + view.verb, 160, view.verb === 'Open' ? 106 : 48, 106, true);
      if (!view.verb || view.verb === 'Open' || (view.verb === 'Place' && !host.built))
        this.ribbon(host.message || 'R  Tools    P  Pause    Enter  Chat', 160, 148, 260);
      const cues = feedback.present({
        viewport: { ...v, width: 320, height: 184, scale: 1, insets: [0, 0, 0, 0] },
        tick: time,
        yaw,
        status: [],
        health: 80,
        threshold: 20,
      });
      for (const p of cues.pickups)
        this.ribbon('+' + p.stack + '  ' + p.id, 262, p.y + 6, 100, true);
      for (const hit of cues.hits)
        this.ribbon('-12', Math.round(hit.x), Math.round(hit.y) - 12, 42, true);
    }
    while (this.count < this.boxes.length) {
      this.boxes.pop();
      this.screen.remove(this.boxes.length);
    }
    for (let i = this.words; i < this.labels.length; i++) this.labels[i]!.hidden = true;
    this.screen.advance(1 / rate);
  }
}

function attach(view: HarborView, canvas: HTMLCanvasElement) {
  const { focus, input } = view;
  const resume = focus.attach(input, canvas);
  const listeners = new AbortController(),
    opts = { signal: listeners.signal };
  canvas.addEventListener('click', resume, opts);
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.code === 'Enter' && focus.resumeRequired) resume();
    },
    opts,
  );
  canvas.addEventListener('contextmenu', (e) => e.preventDefault(), opts);
  const point = (e: PointerEvent) => {
    if (focus.cursor) view.pointer = [e.offsetX, e.offsetY];
  };
  canvas.addEventListener('pointermove', point, opts);
  canvas.addEventListener('pointerdown', point, opts);
  window.addEventListener('blur', () => view.host.events.push({ kind: 'blur' }), opts);
  window.addEventListener('focus', () => view.host.events.push({ kind: 'resume' }), opts);
  return listeners;
}

function presentGhost(
  ghost: THREE.Mesh,
  material: THREE.MeshStandardMaterial,
  placed: boolean,
  proposal?: WorldPlacement,
) {
  ghost.visible = !!proposal || placed;
  material.color.setHex(placed ? 0xb08954 : proposal?.verdict === 'valid' ? 0x42d9bd : 0xff5757);
  material.opacity = placed ? 1 : 0.6;
  material.emissive.copy(material.color).multiplyScalar(placed ? 0.15 : 0.5);
}

/** Mount into an empty, positioned element. The returned function ends the whole view. */
export async function playHarbor(parent: HTMLElement, root: URL, scenario: URL, stage = 'noon') {
  const data: Harbor = await (await fetch(scenario)).json();
  const renderer = new THREE.WebGLRenderer({ antialias: false });
  const scene = new THREE.Scene(),
    camera = new THREE.PerspectiveCamera(62, 1, 0.05, 1500);
  camera.position.fromArray(data.eye);
  const runtime = createAshfoxRuntime({
    scene,
    camera,
    renderer,
    manifestUrl: new URL('ux/manifest.json', root).href,
  });
  const world = await runtime.loadWorld(new URL('current.json', root).href);
  world.setTimeStage(stage);
  await world.spatial.load(0, -1);
  const atlas = await runtime.loadSpriteAtlas();
  const canvas = parent.appendChild(renderer.domElement);
  const field = parent.appendChild(document.createElement('input'));
  field.style.cssText =
    'position:absolute;left:10%;bottom:8%;width:80%;box-sizing:border-box;background:#12151c;color:#f4e6b8;border:2px solid #b08a48;padding:8px;font:16px monospace';
  field.placeholder = 'Enter a message';
  const view = new HarborView(data, field),
    hud = new Overlay(parent, atlas, data.art);
  const { focus, input } = view;
  const listeners = attach(view, canvas);
  const material = new THREE.MeshStandardMaterial({
    transparent: true,
    opacity: 0.6,
    depthWrite: false,
  });
  const geometry = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const ghost = placementGhost(
    geometry,
    material,
    { cell: data.cell, turns: 0, verdict: 'valid' },
    1,
  );
  scene.add(ghost);
  let last = performance.now(),
    elapsed = 0,
    paint: Paint | undefined;
  const direction = new THREE.Vector3();
  renderer.setAnimationLoop((now) => {
    const width = parent.clientWidth,
      height = parent.clientHeight;
    if (!width || !height) return;
    if (width !== canvas.width || height !== canvas.height) renderer.setSize(width, height);
    const scale = Math.max(1, Math.floor(Math.min(width / 320, height / 180)));
    const x = Math.floor((width / scale - 320) / 2) * scale,
      y = Math.floor((height / scale - 180) / 2) * scale;
    const viewport = { width, height, scale, insets: [x, y, x, y] as const };
    elapsed += Math.min((now - last) / 1000, 0.1);
    last = now;
    const pad = navigator.getGamepads?.().find((p) => p?.connected);
    if (pad) input.poll(pad);
    camera.aspect = width / height;
    while (elapsed >= 1 / rate) {
      elapsed -= 1 / rate;
      paint = view.advance(viewport);
      camera.rotation.set(view.pitch, view.yaw, 0, 'YXZ');
      camera.fov = focus.aiming ? 40 : 62;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      const proposal = view.useWorld(world, camera.getWorldDirection(direction).toArray());
      presentGhost(ghost, material, view.host.placed, proposal);
      if (focus.target !== 'pause') world.update(1 / rate, camera);
    }
    if (!paint) return;
    world.render(camera);
    hud.draw(view, paint, viewport);
    renderer.autoClear = false;
    renderer.render(hud.scene, camera);
    renderer.autoClear = true;
  });
  return () => {
    renderer.setAnimationLoop(null);
    listeners.abort();
    view.entry.dispose();
    focus.update({ kind: 'dispose' });
    view.feedback.dispose();
    hud.screen.dispose();
    geometry.dispose();
    material.dispose();
    atlas.texture.dispose();
    runtime.dispose();
    renderer.dispose();
    canvas.remove();
    field.remove();
    hud.labels.forEach((node) => node.remove());
  };
}
