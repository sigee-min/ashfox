import { Interactions } from './gameplay/interact';
import type { InteractionStep } from './spec/gameplay/interact';
import { WorldPrompt, placementPose, type WorldUse, type WorldPlacement } from './ux/world';
import { TextEntry } from './ux/feedback/entry';
import { InputFocus, type FocusRoute } from './ux/focus';
import { type GridFrame, type GridSlot, type GridCommand } from './ux/grid';
import { PlayerInput } from './gameplay/view/input';
import { Feedback } from './ux/feedback';
import { ContainerPair, CraftQueue, HoldSelector, type CraftCommand } from './ux/workflows';
// Harbor trading post. Serve the exported world and UX pack under one root.
import * as THREE from 'three';
import {
  createAshfoxRuntime,
  type AshfoxRegionalWorldHandle,
  type AshfoxUi,
  MissingGlyph,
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
          ? host.slots[1]!.quantity + ' coins - ' + (host.built ? 'Crate ready' : 'No crate')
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
  readonly camera = new THREE.OrthographicCamera(0, 1, 0, -1, 0, 10);
  readonly labels: Parameters<AshfoxUi['draw']>[0][number][] = [];
  readonly keys: string[] = [];
  private dirty = false;
  textMesh?: ReturnType<AshfoxUi['draw']>;
  readonly hintRuns = new Map<string, ReturnType<AshfoxUi['measure']>>();
  readonly boxes: string[] = [];
  count = 0;
  words = 0;
  scale = 1;
  left = 0;
  top = 0;
  constructor(
    readonly ui: AshfoxUi,
    readonly data: Harbor,
  ) {
    this.camera.position.z = 1;
    this.screen = ui.atlas.createScreen(32);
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
  label(text: string, cx: number, y: number, width: number, gold = false) {
    const i = this.words++,
      scale = this.scale;
    const key = [cx, y, width, gold, this.left, this.top, scale, text].join('/');
    if (this.keys[i] === key) return;
    this.keys[i] = key;
    this.dirty = true;
    const run = this.hintRuns.get(text) ?? this.measure(text);
    const top = (this.top + y) * scale;
    this.labels[i] = {
      run,
      x: Math.floor((this.left + cx - run.width / 2) * scale),
      y: top,
      scale,
      tint: gold ? 0xf4d58a : 0xf4f0e3,
      clip: {
        x: (this.left + cx - width / 2) * scale,
        y: top,
        w: width * scale,
        h: 13 * scale,
      },
    };
  }
  ribbon(text: string, cx: number, y: number, w: number, gold = false) {
    this.sprite('ribbon', cx - w / 2, y, w, 24);
    this.label(text, cx, y + 6, w - 10, gold);
  }
  pad = false;
  measure(text: string) {
    try {
      return this.ui.measure('body', text);
    } catch (error) {
      if (!(error instanceof MissingGlyph)) throw error;
      return this.ui.measure('body', error.message);
    }
  }
  hintWidth(text: string) {
    let run = this.hintRuns.get(text);
    if (!run) {
      run = this.measure(text);
      this.hintRuns.set(text, run);
    }
    return run.width;
  }
  hint(action: string, word: string, x: number, y: number, w: number) {
    const key = this.data.keysShown[action]![Number(this.pad)];
    const { themes, defaultTheme } = this.ui.tokens;
    const spacing = themes[defaultTheme]!.spacing!;
    const gap = spacing.gap!;
    const cap = this.hintWidth(key) + 2 * spacing.key_padding!;
    const width = this.hintWidth(word);
    const left = x + Math.floor((w - cap - gap - width) / 2);
    this.sprite('cap', left, y, cap, 16);
    this.label(key, left + cap / 2, y + 2, cap, true);
    this.label(word, left + cap + gap + width / 2, y + 2, width);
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
      ? 'Holding ' + paint.ghost.quantity + ' - Select destination'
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
      this.ribbon(view.bank[selected]!.action, 160, 78, 64, true);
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
    else if (!view.field.hidden) {
      const { value, selectionStart } = view.field;
      const caret = selectionStart ?? value.length;
      this.ribbon(value.slice(0, caret) + '|' + value.slice(caret), 160, 148, 260);
    } else if (view.ring) this.radial(view);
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
    this.flushText(v);
    this.screen.advance(1 / rate);
  }
  private flushText(v: GridFrame['viewport']) {
    if (this.dirty || this.words !== this.labels.length) {
      this.labels.length = this.keys.length = this.words;
      this.dirty = false;
      this.textMesh?.removeFromParent();
      this.textMesh?.geometry.dispose();
      this.textMesh = this.ui.draw(this.labels);
      this.scene.add(this.textMesh);
    }
    if (this.camera.right !== v.width || this.camera.bottom !== -v.height) {
      this.camera.right = v.width;
      this.camera.bottom = -v.height;
      this.camera.updateProjectionMatrix();
    }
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
  const ui = await runtime.loadUi();
  if (!ui) throw new Error('Quay UI required');
  const canvas = parent.appendChild(renderer.domElement);
  const field = parent.appendChild(document.createElement('input'));
  field.style.cssText = 'position:absolute;left:50%;top:85%;opacity:0;pointer-events:none';
  field.placeholder = 'Enter a message';
  const view = new HarborView(data, field),
    hud = new Overlay(ui, data);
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
    renderer.render(hud.scene, hud.camera);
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
    hud.textMesh?.geometry.dispose();
    runtime.dispose();
    renderer.dispose();
    canvas.remove();
    field.remove();
  };
}
