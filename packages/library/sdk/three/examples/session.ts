// Harbor trading post. Serve the exported world and UX pack under one root.
import * as THREE from 'three';
import {
  CapsuleControl,
  CapsuleMotion,
  Combat,
  DeltaSession,
  DeltaBlocks,
  Navigation,
  type BlockCommand,
  type BlockProduct,
  type BlockResult,
  type NavigationChange,
  GameplayDebug,
  Mounts,
  SpatialWorld,
  type AshfoxActor,
  type EntityFrame,
  type GameplaySample,
  type Interactable,
  type DeltaBase,
  type DeltaDocument,
  type MountBody,
  type MountPort,
  type SpatialQuery,
  type CombatContact,
  type CombatSphere,
  type SpatialPoint,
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
  placementPose,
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
  pitch: number;
  reach: number;
  notices: { ticks: number; order: ('pickup' | 'damage')[] };
  close: [number, number, number, number];
  keysShown: Record<string, [string, string]>;
  hints: Record<string, [string, string, number, number, number][]>;
  turns: WorldPlacement['turns'];
  wheel: [string, number, number][];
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
      const receipt: Decision = {
        kind: 'result',
        view,
        requestId,
        resource,
        generation,
        status,
      };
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
          inputs: [
            {
              id: 'coin',
              units: this.data.cost,
              available: wallet.quantity,
              reserved: 0,
            },
          ],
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
  pitch: number;
  noticeEnd = 0;
  viewport: GridFrame['viewport'];
  constructor(
    readonly data: Harbor,
    readonly field: HTMLInputElement,
  ) {
    this.viewport = data.grid.viewport;
    this.pitch = data.pitch;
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
    if (action === 'chat' && press) this.noticeEnd = 0;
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
    if (point && press && action === 'click') {
      const { insets, scale } = this.viewport;
      const [x, y, w, h] = this.data.close;
      const dx = (point[0] - insets[0]) / scale - x,
        dy = (point[1] - insets[1]) / scale - y;
      if (dx >= 0 && dx < w && dy >= 0 && dy < h) {
        this.focus.update({ kind: 'pop' });
        host.open = false;
        return;
      }
    }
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
          ? host.slots[1]!.quantity + ' coins · ' + (host.built ? 'Crate ready' : 'No crate')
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
    this.viewport = viewport;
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
    const place = this.mode === 'Place' && !host.placed && !host.gathered,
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
      ? {
          cell: data.cell,
          turns: data.turns,
          verdict: valid() ? 'valid' : 'denied',
        }
      : undefined;
    const step: InteractionStep = {
      tick: this.tick,
      views: [{ actor, eye: data.eye, forward, reach: data.reach, minCosine: 0.65 }],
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
      {
        glyph: data.keysShown.use![Number(this.input.usingPad)],
        verb,
        placement: proposal,
      },
    );
    this.verb = this.time < this.noticeEnd ? '' : (shown?.verb ?? '');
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
      host.placed = false;
      this.noticeEnd = this.time + host.data.notices.ticks;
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
    readonly data: Harbor,
  ) {
    this.screen = atlas.createScreen(32);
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
    this.screen.put(slot, this.data.art[role]!, { x, y, w, h, scale });
  }
  span(text: string) {
    const i = this.words++;
    if (!this.labels[i]) {
      const node = this.parent.appendChild(document.createElement('span'));
      node.style.cssText =
        'pointer-events:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      this.labels[i] = node;
    }
    const node = this.labels[i]!;
    if (node.hidden) node.hidden = false;
    if (node.textContent !== text) node.textContent = text;
    return node;
  }
  label(text: string | HTMLInputElement, cx: number, y: number, width: number, gold = false) {
    const node = typeof text === 'string' ? this.span(text) : text;
    const s = this.scale;
    const key = [cx, y, width, gold, this.left, this.top, s].join('/');
    if (node.dataset.layout === key) return;
    node.dataset.layout = key;
    const style = node.style;
    style.position = 'absolute';
    style.textAlign = 'center';
    style.color = gold ? '#f4d58a' : '#f4f0e3';
    style.font = '600 ' + s * 9 + 'px/' + s * 12 + 'px system-ui, sans-serif';
    style.left = (this.left + cx - width / 2) * s + 'px';
    style.top = (this.top + y) * s + 'px';
    style.width = width * s + 'px';
  }
  ribbon(text: string | HTMLInputElement, cx: number, y: number, w: number, gold = false) {
    this.sprite('ribbon', cx - w / 2, y, w, 24);
    this.label(text, cx, y + 6, w - 10, gold);
  }
  pad = false;
  hint(action: string, word: string, x: number, y: number, w: number) {
    const key = this.data.keysShown[action]![Number(this.pad)];
    const cap = Math.max(18, 8 + key.length * 6);
    this.sprite('cap', x, y, cap, 16);
    this.label(key, x + cap / 2, y + 2, cap - 2, true);
    this.label(word, x + cap + (w - cap) / 2, y + 2, w - cap - 4);
  }
  hints(id: string) {
    for (const hint of this.data.hints[id]!) this.hint(...hint);
  }
  inventory(view: HarborView, paint: Paint) {
    const { host, data } = view;
    this.sprite('panel', 12, 6, 296, 168);
    this.sprite('title', 30, 14, 240, 24);
    this.label(data.title, 150, 20, 224, true);
    this.sprite('close', ...data.close);
    paint.controls.forEach((c, i) => {
      const [x, y] = c.bounds;
      this.label(['Till', 'Purse', 'Locker', 'Hand'][i]!, x + 18, y - 14, 58);
      this.sprite(c.id === paint.focus ? 'chosen' : 'slot', x, y, 36, 36);
      if (c.id === paint.focus) this.sprite('focus', x, y, 36, 36);
      if (c.quantity) this.sprite(i < 2 ? 'coin' : 'tool', x + 10, y + 6, 16, 16);
      this.label(String(c.quantity), x + 18, y + 21, 28, true);
    });
    const status = paint.ghost
      ? 'Holding ' + paint.ghost.quantity + ' · Select destination'
      : host.pending.length
        ? 'Waiting for confirmation'
        : host.message;
    if (status) this.label(status, 160, 98, 276);
    else this.hints('take');
    this.sprite('ribbon', 34, 115, 252, 24);
    this.hints(host.built ? 'ready' : 'craft');
    if (!host.built) this.label('Key + ' + data.cost + ' coins', 210, 121, 114, true);
    this.hints('stores');
  }
  radial(view: HarborView) {
    const selected = view.wheel.selected;
    this.data.wheel.forEach(([role, x, y], i) =>
      this.sprite(
        role + (i === 2 * Number(selected) && selected != null ? 'Lit' : ''),
        x,
        y,
        64,
        64,
      ),
    );
    if (selected == null || !view.bank[selected]) this.sprite('centre', 148, 78, 24, 24);
    view.bank.forEach(({ action }, i) =>
      this.sprite(action, [152, 205, 152, 99][i]!, [29, 82, 135, 82][i]!, 16, 16),
    );
    if (selected != null && view.bank[selected])
      this.label(view.bank[selected]!.action, 160, 84, 44, true);
  }
  notices({ feedback, time, yaw }: HarborView) {
    const cues = feedback.present({
      viewport: {
        width: 320,
        height: 184,
        scale: 1,
        insets: [0, 0, 0, 0],
      },
      tick: time,
      yaw,
      status: [],
      health: 80,
      threshold: 20,
    });
    for (const kind of this.data.notices.order) {
      if (kind === 'pickup')
        for (const p of cues.pickups) {
          this.sprite('ribbon', 218, p.y + 6, 88, 24);
          this.sprite('coin', 228, p.y + 10, 16, 16);
          this.label('+' + p.stack + ' ' + p.id, 270, p.y + 12, 50, true);
        }
      else
        for (const hit of cues.hits) {
          const x = Math.round(hit.x) - 14,
            y = Math.round(hit.y) - 9;
          this.sprite('minus', x, y, 10, 18);
          this.sprite('one', x + 10, y, 8, 18);
          this.sprite('two', x + 18, y, 10, 18);
        }
    }
  }
  draw(view: HarborView, paint: Paint, v: GridFrame['viewport']) {
    this.count = this.words = 0;
    this.scale = v.scale;
    this.left = v.insets[0] / v.scale;
    this.top = v.insets[1] / v.scale;
    this.pad = view.input.usingPad;
    const { focus, host } = view;
    if (focus.target === 'pause') {
      this.sprite('ribbon', 56, 78, 208, 24);
      this.label('Paused', 107, 84, 74, true);
      this.hints('pause');
    } else if (host.open) this.inventory(view, paint);
    else if (!view.field.hidden) this.ribbon(view.field, 160, 148, 260);
    else if (view.ring) this.radial(view);
    else if (focus.resumeRequired) this.ribbon('Click to aim', 160, 78, 140, true);
    else if (focus.playing) {
      this.sprite('aim', 152, 82, 16, 16);
      if (view.verb) {
        const y = view.verb === 'Open' ? 106 : 42;
        this.sprite('ribbon', 112, y, 96, 24);
        this.hint('use', view.verb, 130, y + 4, 62);
      }
      if (!view.verb || view.verb === 'Open' || (view.verb === 'Place' && !host.built)) {
        this.sprite('ribbon', 26, 148, 268, 24);
        if (host.message) this.label(host.message, 160, 154, 248);
        else this.hints('hud');
      }
      if (view.time < view.noticeEnd) this.notices(view);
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

function presentGhost(ghost: THREE.Object3D, placed: boolean, proposal?: WorldPlacement) {
  ghost.visible = !!proposal || placed;
  if (!ghost.visible) return;
  const state = placed ? 'placed' : proposal?.verdict;
  if (ghost.userData.state === state) return;
  ghost.userData.state = state;
  ghost.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    const material: THREE.MeshStandardMaterial = node.material;
    material.transparent = !placed;
    material.depthWrite = placed;
    material.opacity = placed ? 1 : 0.6;
    material.emissive.setHex(placed ? 0 : state === 'valid' ? 0x12685c : 0x8c1717);
    material.needsUpdate = true;
  });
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
  await world.spatial.load(0, 0);
  const atlas = await runtime.loadSpriteAtlas();
  const canvas = parent.appendChild(renderer.domElement);
  const field = parent.appendChild(document.createElement('input'));
  field.style.cssText =
    'appearance:none;margin:0;padding:0;background:transparent;border:0;outline:none;height:1lh';
  field.placeholder = 'Enter a message';
  const view = new HarborView(data, field),
    hud = new Overlay(parent, atlas, data);
  const { focus, input } = view;
  const listeners = attach(view, canvas);
  const ghost = placementPose(
    new THREE.Group(),
    { cell: data.cell, turns: data.turns, verdict: 'valid' },
    1,
  );
  ghost.visible = false;
  scene.add(ghost);
  await runtime.spawn('spruce_chest', { world, parent: ghost });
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
      presentGhost(ghost, view.host.placed, proposal);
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
    scene.remove(ghost);
    atlas.texture.dispose();
    runtime.dispose();
    renderer.dispose();
    canvas.remove();
    field.remove();
    hud.labels.forEach((node) => node.remove());
  };
}

interface Crossing {
  wall: Point[];
  material: string;
  player: string;
  weapon: string;
  vehicle: string;
  hand: string;
  muzzle: string;
  walk: string;
  sit: string;
  aim: string;
  draw: string;
  release: string;
  feet: Point;
  pickup: Point;
  target: Point;
  cart: Point;
}
const crossingFrame = (root: THREE.Object3D): EntityFrame => {
  root.updateWorldMatrix(true, false);
  const column = (i: number) =>
    new THREE.Vector3().setFromMatrixColumn(root.matrixWorld, i).toArray();
  return { pos: column(3), basis: [column(0), column(1), column(2)] };
};
const crossingVector = (p: SpatialPoint) => new THREE.Vector3(...p);
const crossingVehicle = { id: 'carrier', generation: 2 };
const crossingTarget = { id: 'target', generation: 3 };

function crossingRide(cart: AshfoxActor, space: SpatialWorld) {
  const data = cart.colliders;
  const seat = data?.spaces?.find((s) => s.role === 'seat');
  if (!data || !seat) throw Error('Vehicle needs a seat and collision product');
  const poses = new Map<string, EntityFrame>();
  const parts = new Map(
    [...data.colliders.map((c) => c.bone), seat.bone].map((key) => {
      const node = cart.root.getObjectByName(key) ?? cart.getAnchor(key);
      if (!node) throw Error('Missing carrier bone ' + key);
      poses.set(key, crossingFrame(node));
      return [key, node] as const;
    }),
  );
  const release = space.bind({
    id: crossingVehicle.id,
    root: crossingFrame(cart.root),
    poses,
    body: {
      frames: Object.fromEntries(poses),
      ports: [],
      boxes: [],
      solids: data.colliders,
      sockets: [seat],
    },
  });
  function refit() {
    for (const [key, node] of parts) poses.set(key, crossingFrame(node));
    space.refit();
  }
  const port = (): MountPort => ({
    carrier: crossingVehicle,
    space: seat,
    bone: poses.get(seat.bone)!,
    driver: true,
  });
  const rider: MountBody = {
    instance: actor,
    role: 'seat',
    size: seat.load,
    offset: [0, -8.61646 / 16, 0],
    capsule: { radius: 0.24, height: 1.94 },
    probes: [
      { center: [0, 1.25, 0], axis: [0, 0.45, 0], radius: 0.24 },
      { center: [0, 0.65, -0.27], half: [0.25, 0.11, 0.27] },
    ],
  };
  let riding = false;
  const mounts = new Mounts({
    active: () => true,
    port,
    authorize: () => true,
    control: (_, carrier) => {
      riding = !!carrier;
    },
    recover: () => {
      riding = false;
    },
  });
  return {
    release,
    *samples(): Generator<GameplaySample> {
      for (const [index, part] of data.colliders.entries()) {
        if (part.shape === 'box')
          yield {
            layer: 'solids',
            id: JSON.stringify([crossingVehicle.id, index]),
            frame: poses.get(part.bone)!,
            min: part.min,
            max: part.max,
          };
      }
    },
    get riding() {
      return riding;
    },
    board(frame: EntityFrame, tick: number) {
      const token = mounts.reserve(rider, crossingVehicle, seat.id);
      return token === undefined ? undefined : mounts.board(space, token, frame, 2.5, tick);
    },
    drive(speed: number, tick: number) {
      const before = cart.root.position.clone();
      mounts.drive(actor, { steering: 0, brake: 0, propulsion: speed }, () =>
        cart.root.translateZ(-speed / rate),
      );
      refit();
      const frame = mounts.follow(space, actor, tick, 1 / rate);
      if (!frame) {
        cart.root.position.copy(before);
        refit();
      }
      return frame;
    },
    leave() {
      const p = cart.root.position;
      return mounts.dismount(space, actor, [
        { above: [p.x + 1.6, p.y + 1.4, p.z - 0.7], drop: 2.5, water: false },
      ]);
    },
  };
}

type WallReceipt = Extract<BlockResult, { command: BlockCommand }>;
/** One private connection to the installed host for this player. */
export interface CrossingHost {
  prepare(command: BlockCommand): Promise<BlockProduct>;
  confirm(receipt: WallReceipt): Promise<unknown>;
  discard(command: BlockCommand, reason: 'rejected'): Promise<unknown>;
  close(): void;
}

function crossingCheckpoint(
  world: AshfoxRegionalWorldHandle,
  config: Crossing,
  door: Interactable,
) {
  const blocks = new DeltaBlocks(world.revision);
  const base: DeltaBase = {
    ...world.revision,
    entities: new Map(),
    cell: (row) =>
      row.before === config.material &&
      !row.after &&
      config.wall.some((cell) => cell.join() === row.cell.join()),
    window: () => false,
    entity: (e) =>
      e.id === actor.id && e.asset === config.player && !!e.motion && !e.link && !e.action,
    interaction: (s) => s.id === door.target.id && s.value >= 0 && s.value <= 90,
  };
  const storageKey = 'crossing/' + base.baseDigest + '/' + config.player;
  let bytes: Uint8Array | undefined;
  return {
    blocks,
    save(tick: number, player: AshfoxActor, motion: CapsuleMotion, logic: Interactions) {
      const uses = logic.settled([actor]);
      if (!uses) return false;
      const doc: DeltaDocument = {
        world: base.world,
        baseDigest: base.baseDigest,
        revision: blocks.revision.revision,
        tick,
        period: 1 / rate,
        cells: blocks.cells(),
        removed: [],
        windows: [],
        ...uses,
        entities: [
          {
            id: actor.id,
            asset: config.player,
            frame: crossingFrame(player.root),
            motion: { velocity: motion.velocity, yaw: motion.yawRadians },
          },
        ],
      };
      bytes = DeltaSession.serialize(doc);
      localStorage.setItem(storageKey, JSON.stringify([...bytes]));
      return true;
    },
    restore() {
      const stored = localStorage.getItem(storageKey);
      if (!bytes && stored) bytes = Uint8Array.from(JSON.parse(stored));
      if (!bytes) return;
      let doc: DeltaDocument;
      try {
        doc = DeltaSession.validate(bytes, { ...base, ...world.revision });
      } catch (error) {
        if (
          world.revision.revision === 0 &&
          DeltaSession.validate(bytes, { ...base, revision: 1 }).cells.length === config.wall.length
        )
          return 'replay';
        throw error;
      }
      const row = doc.entities[0]!;
      const motion = new CapsuleMotion(row.frame.pos);
      motion.velocity.splice(0, 3, ...row.motion!.velocity);
      motion.yawRadians = row.motion!.yaw;
      const logic = new Interactions();
      if (!logic.hydrate(world, [door], new Map([[actor.id, actor]]), doc)) return;
      return { motion, logic };
    },
  };
}

class CrossingGame {
  readonly space: SpatialWorld;
  readonly ride: ReturnType<typeof crossingRide>;
  readonly combat = new Combat();
  readonly door: Interactable;
  readonly checkpoint: ReturnType<typeof crossingCheckpoint>;
  readonly c: Crossing;
  readonly keys = new Set<string>();
  readonly press = new Set<string>();
  readonly listeners = new AbortController();
  tick = 0;
  motion: CapsuleMotion;
  logic = new Interactions();
  held: AshfoxActor | null = null;
  pending = false;
  aim = false;
  loaded = false;
  impact?: CombatContact;
  walking = false;
  enabled = false;
  last?: EntityFrame;
  message = 'WASD walk · E door · F pick up · Z aim · Space fire · B board or leave · G inspect';
  readonly profile = {
    height: 1.94,
    radius: 0.24,
    stepHeight: 1.1,
    minGroundY: 0.7,
    gravity: 18,
    jumpSpeed: 5,
    waterDrag: 2,
    buoyancy: 1.2,
  };
  readonly control = new CapsuleControl(this.profile, actor.id);
  readonly nav: Navigation;
  path = 0;
  receipt?: WallReceipt;
  publish?: () => BlockResult;
  editing = false;
  replay = false;

  constructor(
    readonly world: AshfoxRegionalWorldHandle,
    readonly scenario: Harbor & { crossing: Crossing },
    readonly player: AshfoxActor,
    readonly weapon: AshfoxActor,
    readonly target: AshfoxActor,
    cart: AshfoxActor,
    readonly debug: GameplayDebug,
    readonly host: CrossingHost,
  ) {
    this.c = scenario.crossing;
    const [x, y, z] = this.c.wall[0]!;
    this.nav = new Navigation(
      {
        min: [x + 0.5, y - 1.5, z - 0.5],
        top: y + 1,
        pitch: 0.5,
        width: 1,
        depth: 5,
      },
      this.profile,
    );

    if (!(world.spatial instanceof SpatialWorld)) throw Error('Spatial world unavailable');
    this.space = world.spatial;
    this.ride = crossingRide(cart, this.space);
    this.motion = new CapsuleMotion(this.c.feet);
    this.door = {
      target: { id: scenario.leaf, generation: 4 },
      point: scenario.door,
      prompt: 'Open',
      leaf: {
        placement: scenario.placement,
        id: scenario.leaf,
        pivot: scenario.pivot,
        axis: [0, 1, 0],
        motion: 'hinge',
        initial: 0,
        closed: 0,
        open: 90,
        step: 4,
        obstruction: 'reverse',
      },
    };

    this.checkpoint = crossingCheckpoint(world, this.c, this.door);
    const { keys, press, listeners } = this;
    window.addEventListener(
      'keydown',
      (e) => {
        if (!e.repeat) press.add(e.code);
        keys.add(e.code);
      },
      { signal: listeners.signal },
    );
    window.addEventListener('keyup', (e) => keys.delete(e.code), {
      signal: listeners.signal,
    });
    window.addEventListener(
      'blur',
      () => {
        keys.clear();
        press.clear();
      },
      { signal: listeners.signal },
    );
  }
  async edit() {
    const { blocks } = this.checkpoint;
    const action = blocks.cells().length ? 'place' : 'break';
    const command: BlockCommand = {
      expected: this.world.revision,
      commandId: 'wall-' + this.tick,
      changes: this.c.wall.map((cell) => ({
        cell,
        material: this.c.material,
        action,
      })),
    };
    const occupants = () =>
      [this.motion.position, this.c.target].map(([x, y, z]): NavigationChange => ({
        min: [x - 0.24, y, z - 0.24],
        max: [x + 0.24, y + 1.94, z + 0.24],
      }));
    this.editing = true;
    this.message = 'Preparing wall';
    blocks.begin();
    let prepared = false;
    try {
      const product = await this.host.prepare(command);
      prepared = true;
      const commit = await this.world.prepareBlocks(
        command,
        product,
        { limit: this.c.wall.length, permit: () => true, occupants },
        this.nav,
        this.listeners.signal,
      );
      const result = await new Promise<BlockResult>((resolve) => {
        this.publish = () => {
          const receipt = commit();
          resolve(receipt);
          return receipt;
        };
      });
      if ('failure' in result) throw Error(result.failure);
      prepared = false;
      this.receipt = result;
      blocks.committed(command, result.revision);
      await this.host.confirm(result);
      this.message = 'Wall revision ' + result.revision.revision;
    } catch (error) {
      if (prepared) await this.host.discard(command, 'rejected');
      this.replay = false;
      blocks.cancelled();
      this.message = String(error);
    } finally {
      this.editing = false;
    }
  }
  move() {
    const axis = (a: string, b: string) => Number(this.keys.has(a)) - Number(this.keys.has(b));
    const v = new THREE.Vector3(axis('KeyD', 'KeyA'), 0, axis('KeyS', 'KeyW'))
      .normalize()
      .multiplyScalar(2.8);
    if (this.press.has('KeyB')) {
      if (this.ride.riding) {
        const release = this.ride.leave();
        if (release) {
          this.motion = new CapsuleMotion(release.frame.pos);
          this.motion.velocity.splice(0, 3, ...release.velocity);
          this.player.stop();
          this.message = 'On foot';
        } else this.message = 'Exit blocked';
      } else {
        const seat = this.ride.board(crossingFrame(this.player.root), this.tick);
        if (seat) {
          this.player.root.position.fromArray(seat.pos);
          this.player.root.rotation.y = Math.atan2(seat.basis[2][0], seat.basis[2][2]);
          this.player.play(this.c.sit);
          this.walking = false;
          this.message = 'W / S to drive';
        } else this.message = 'Move to the entry or clear the seat';
      }
    }
    if (this.ride.riding) {
      const frame = this.ride.drive(-v.z, this.tick);
      if (frame) this.player.root.position.fromArray(frame.pos);
      return;
    }
    this.control.step(
      this.space,
      this.tick,
      this.motion,
      {},
      { kind: 'host', velocity: v.toArray() },
      1 / rate,
    );
    this.player.root.position.fromArray(this.motion.position);
    if (v.lengthSq()) this.motion.yawRadians = Math.atan2(-v.x, -v.z);
    this.player.root.rotation.y = this.motion.yawRadians;
    if (this.walking !== !!v.lengthSq()) {
      this.walking = !this.walking;
      if (this.walking) this.player.play(this.c.walk, { loop: true });
      else this.player.stop();
    }
    if (this.motion.status === 'unknown' || this.motion.status === 'truncated')
      this.message = this.motion.status;
  }
  use() {
    const eye = this.player.root.position.clone().add(new THREE.Vector3(0, 1.5, 0));
    const forward = this.player.root.getWorldDirection(new THREE.Vector3()).negate();
    const result = this.logic.step(this.world, {
      tick: this.tick,
      views: [
        {
          actor,
          eye: eye.toArray(),
          forward: forward.toArray(),
          reach: this.scenario.reach,
          minCosine: 0.5,
        },
      ],
      targets: [this.door],
      bodies: [
        {
          from: crossingVector(this.motion.position)
            .sub(crossingVector(this.motion.actual))
            .setY(this.motion.position[1] + 0.97 - this.motion.actual[1])
            .toArray(),
          to: crossingVector(this.motion.position)
            .add(new THREE.Vector3(0, 0.97, 0))
            .toArray(),
          axis: [0, 0.73, 0],
          radius: 0.24,
        },
      ],
      commands: this.press.has('KeyE')
        ? [
            {
              actor,
              target: this.door.target,
              action: 'use',
              sequence: this.tick,
              expectedRevision: this.logic.state(this.door.target)?.revision ?? 0,
            },
          ]
        : [],
      permit: () => !this.ride.riding,
    });
    if (result?.results.length) this.message = result.results[0]!.status;
    if (this.press.has('KeyF') && !this.held && !this.pending) {
      if (this.player.root.position.distanceTo(this.weapon.root.position) > 2) {
        this.message = 'Move closer to the weapon';
        return;
      }
      this.pending = true;
      void this.player
        .equip(this.c.hand, this.c.weapon)
        .then((item) => {
          this.held = item;
          this.weapon.root.visible = !item;
          this.message = item ? 'Equipped' : 'Grip unavailable';
        })
        .catch(() => {
          this.message = 'Equipment unavailable';
        })
        .finally(() => {
          this.pending = false;
        });
    }
  }
  updateAim() {
    const active = !!this.held && !this.ride.riding && this.keys.has('KeyZ');
    if (active === this.aim) return;
    this.aim = active;
    if (active) {
      this.player.play(this.c.aim, { loop: true });
      this.loaded = true;
      this.held?.play(this.c.draw);
    } else if (!this.ride.riding && !this.walking) this.player.stop();
  }
  onContact(h: CombatContact) {
    if (h.target?.id === crossingTarget.id) {
      this.impact = h;
      this.target.play(this.c.aim);
    }
    this.message = h.region + ' @ ' + h.point.map((n) => n.toFixed(2)).join(', ');
  }
  fight() {
    const start = (this.tick - 1) / rate,
      end = this.tick / rate;
    const muzzle = this.held?.getAnchor(this.c.muzzle),
      current = muzzle && crossingFrame(muzzle);
    const sphere = (
      frame: EntityFrame,
      offset: Point,
      radius: number,
      previous = frame,
    ): CombatSphere => ({ previous, current: frame, offset, radius });
    const zone = {
      ...sphere(crossingFrame(this.target.root), [0, 1.1, 0], 0.45),
      region: crossingTarget.id,
      surface: this.c.player,
    };
    const attack = current && sphere(current, [0, 0, 0], 0.035, this.last);
    this.last = current;
    this.updateAim();
    const direction = this.player.root.getWorldDirection(new THREE.Vector3()).negate();
    if (this.aim && current) {
      const toward = crossingVector(zone.current.pos)
        .add(crossingVector(zone.offset))
        .sub(crossingVector(current.pos))
        .normalize();
      if (direction.dot(toward) >= 0.9) direction.copy(toward);
    }
    const query: SpatialQuery = {
      origin: current?.pos ?? this.motion.position,
      probe: { kind: 'point' },
      path: {
        kind: 'cast',
        direction: direction.toArray(),
        travel: 20,
      },
      limit: 4,
    };
    if (
      this.aim &&
      this.loaded &&
      current &&
      this.press.has('Space') &&
      query.path.kind === 'cast'
    ) {
      this.loaded = false;
      this.held?.play(this.c.release);
      this.combat.cue(
        {
          instance: actor,
          generation: actor.generation,
          cycle: this.tick,
          eventId: this.c.release,
          semantic: 'projectile_release',
          edge: 'point',
          time: 0,
          startSeconds: start,
          endSeconds: end,
        },
        start,
        {
          kind: 'ray',
          origin: query.origin,
          displacement: crossingVector(query.path.direction)
            .multiplyScalar(query.path.travel)
            .toArray(),
          radius: 0,
        },
      );
    }
    if (this.impact && start >= this.impact.time + 0.4) {
      this.target.stop();
      this.impact = undefined;
    }
    let hit: CombatContact | undefined;
    this.combat.step(
      start,
      end,
      [
        { instance: actor, attacks: attack ? [attack] : [], hurt: [] },
        { instance: crossingTarget, attacks: [], hurt: [zone] },
      ],
      this.space,
      (h) => {
        hit = h;
        this.onContact(h);
        return false;
      },
    );
    if (!this.enabled) return;
    hit ??= this.impact;
    const ride = this.ride,
      viewAim = this.aim && this.loaded,
      config = this.c,
      wall = this.wallSamples();
    const support = !ride.riding && this.motion.groundId;
    const { position, groundNormal } = this.motion;
    this.debug.update(
      {
        layers: new Set([
          'contacts',
          'sweeps',
          'sockets',
          'attacks',
          'hurt',
          'solids',
          'dirty',
          'links',
        ]),
        observer: this.player.root.position.toArray(),
        origin: [0, 0, 0],
        distance: 12,
        visits: 96,
        segments: 1200,
        revision: this.space.revision,
      },
      function* (): Generator<GameplaySample> {
        yield* wall;
        if (support)
          yield {
            layer: 'contacts',
            id: support,
            hit: { point: position, normal: groundNormal },
          };
        if (hit) yield { layer: 'contacts', id: hit.region, hit };
        if (current && attack) {
          yield { layer: 'sockets', id: config.muzzle, frame: current };
          yield { layer: 'attacks', id: config.release, sphere: attack };
          if (viewAim) yield { layer: 'sweeps', id: config.release, query };
        }
        yield { layer: 'hurt', id: zone.region, sphere: zone };
        yield* ride.samples();
      },
    );
  }
  *wallSamples(): Generator<GameplaySample> {
    const { receipt } = this,
      route = this.nav.route(this.path);
    const [x, y, z] = this.c.wall[0]!;
    const wall = this.space.query({
      origin: [x + 0.5, y + 0.5, z + 1.5],
      probe: { kind: 'point' },
      path: { kind: 'cast', direction: [0, 0, -1], travel: 1.5 },
      limit: 1,
    }).hits[0];
    if (wall) yield { layer: 'contacts', id: wall.id, hit: wall };
    if (receipt)
      for (const index of receipt.command.changes.keys())
        yield {
          layer: 'dirty',
          receipt,
          index,
          blockMeters: 1,
          id: receipt.command.commandId,
        };
    for (let i = 1; i < route.points.length; i++)
      yield {
        layer: 'links',
        id: 'wall',
        from: route.points[i - 1]!,
        to: route.points[i]!,
      };
  }
  restore() {
    this.replay = false;
    try {
      const saved = this.checkpoint.restore();
      if (saved === 'replay') {
        this.replay = true;
        void this.edit();
      } else if (saved) {
        this.motion = saved.motion;
        this.logic = saved.logic;
        this.player.root.position.fromArray(this.motion.position);
        this.player.root.rotation.y = this.motion.yawRadians;
        this.last = undefined;
        this.message = 'Restored';
      }
    } catch (error) {
      this.message = String(error);
    }
  }
  step() {
    this.tick++;
    if (this.press.has('KeyG')) {
      this.enabled = !this.enabled;
      if (!this.enabled) this.debug.dispose();
    }
    if (this.press.has('KeyX') && !this.ride.riding && !this.editing) void this.edit();
    if (this.editing) {
      this.publish?.();
      this.publish = undefined;
      this.press.clear();
      return this.message;
    }
    if (this.nav.route(this.path).status === 'stale') {
      const [x, y, z] = this.c.wall[0]!;
      this.path = this.nav.request([x + 0.5, y, z - 0.5], [x + 0.5, y - 1, z + 1.5]);
    }
    this.nav.advance(this.space, 12, []);
    this.move();
    this.use();
    if (!this.ride.riding && this.held && !this.pending) {
      if (this.press.has('KeyK'))
        this.message = this.checkpoint.save(this.tick, this.player, this.motion, this.logic)
          ? 'Saved'
          : 'Wait for door';
      if (this.press.has('KeyL') || this.replay) this.restore();
    }
    this.fight();
    this.press.clear();
    return this.enabled && !this.ride.riding && this.motion.groundId
      ? this.message + ' · support ' + this.motion.groundId
      : this.message;
  }
  dispose() {
    this.listeners.abort();
    this.host.close();
    this.ride.release();
    this.debug.dispose();
  }
}

/** A game pack beside the regional world. The caller owns the surrounding page. */
export async function playCrossing(
  parent: HTMLElement,
  root: URL,
  scenario: URL,
  host: CrossingHost,
) {
  const data: Harbor & { crossing: Crossing } = await (await fetch(scenario)).json(),
    c = data.crossing;
  const renderer = new THREE.WebGLRenderer(),
    scene = new THREE.Scene(),
    camera = new THREE.PerspectiveCamera(52, 16 / 9, 0.05, 1000);
  const runtime = createAshfoxRuntime({
    scene,
    camera,
    renderer,
    manifestUrl: new URL('crossing/manifest.json', root).href,
  });
  const world = await runtime.loadWorld(new URL('current.json', root).href);
  const cells = new Set(
    [c.feet, c.pickup, c.target, c.cart, data.door].map(([x, , z]) =>
      [Math.floor(x / world.spatial.side), Math.floor(z / world.spatial.side)].join(','),
    ),
  );
  for (const key of cells) {
    const [x, z] = key.split(',').map(Number);
    await world.spatial.load(x!, z!);
  }
  const spawn = (id: string, position: Point) => runtime.spawn(id, { world, position });
  const [player, weapon, target, cart] = await Promise.all([
    spawn(c.player, c.feet),
    spawn(c.weapon, c.pickup),
    spawn(c.player, c.target),
    spawn(c.vehicle, c.cart),
  ]);
  const game = new CrossingGame(
    world,
    data,
    player,
    weapon,
    target,
    cart,
    new GameplayDebug(scene),
    host,
  );
  parent.appendChild(renderer.domElement);
  const status = parent.appendChild(document.createElement('output'));
  status.style.cssText =
    'position:absolute;bottom:4%;left:4%;background:#112130eb;color:white;padding:.65em 1em;font:16px monospace';
  let elapsed = 0,
    previous = performance.now();
  renderer.setAnimationLoop((now) => {
    const w = parent.clientWidth,
      h = parent.clientHeight;
    if (!w || !h) return;
    if (renderer.domElement.width !== w || renderer.domElement.height !== h) {
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    elapsed += Math.min(0.1, (now - previous) / 1000);
    previous = now;
    while (elapsed >= 1 / rate) {
      elapsed -= 1 / rate;
      world.update(1 / rate, camera);
      runtime.update(1 / rate, camera);
      status.value = game.step();
    }
    const focus = player.root.position.clone().add(new THREE.Vector3(0, 1, 0));
    if (game.aim) focus.lerp(target.root.position.clone().add(new THREE.Vector3(0, 1, 0)), 0.45);
    const wide = game.ride.riding || player.root.position.z > 0;
    if (wide) {
      focus.x -= 0.6;
      if (game.ride.riding) {
        focus.y -= 0.7;
        focus.z += 0.6;
      }
    } else if (!game.aim) focus.y += 0.35;
    camera.position
      .copy(focus)
      .add(
        wide
          ? new THREE.Vector3(4.8, 2.1, 4.6)
          : game.aim
            ? new THREE.Vector3(-0.4, 3.8, 3.6)
            : new THREE.Vector3(-1.2, 1.6, 4.4),
      );
    camera.lookAt(focus);
    world.render(camera);
  });
  return () => {
    renderer.setAnimationLoop(null);
    game.dispose();
    runtime.dispose();
    renderer.dispose();
    renderer.domElement.remove();
    status.remove();
  };
}
