import { createUxSession, stepUxSession } from '../../../../spec/ux/session';
import type {
  UxControl,
  UxEndpoint,
  UxEvent,
  UxFrame,
  UxSession,
  UxStep,
} from '../../../../spec/ux/contract';

export type GridIntent =
  'primary' | 'secondary' | 'quick' | 'cancel' | { number: number } | { wheel: number };
type GridOperation = 'merge' | 'move' | 'swap';
export interface GridSlot extends UxControl {
  readonly endpoint: UxEndpoint & { slot: string };
  /** Stable stack identity. The host changes it on replacement. */
  readonly stack: string | null;
  readonly quantity: number;
  readonly capacity: number;
  readonly durability?: number;
  /** Fraction of one clockwise revolution from twelve o'clock. */
  readonly cooldown?: number;
  readonly tier?: string;
  /** Unique permitted destinations, in host order. */
  readonly routes?: readonly {
    id: string;
    operation: GridOperation;
    quick?: boolean;
  }[];
  readonly comparison?: string;
}
export interface GridFrame extends UxFrame<GridIntent> {
  readonly snapshot: readonly GridSlot[];
  readonly hotbar: readonly string[];
  readonly scrolling?: boolean;
  /** Measured size of each card in safe logical pixels. */
  readonly card?: readonly [number, number];
}
interface GridLeg {
  endpoint: GridSlot['endpoint'];
  operation: GridOperation;
  quantity: number;
}
export type GridCommand = { kind: 'select' } | { kind: 'transfer'; legs: GridLeg[] };
interface GridHeld {
  id: string;
  endpoint: GridSlot['endpoint'];
  stack: string;
  quantity: number;
  device: string;
}
export interface SlotGrid {
  readonly session: UxSession<GridCommand>;
  readonly held: GridHeld | null;
}
export function createSlotGrid(view: string): SlotGrid {
  return { session: createUxSession(view), held: null };
}

function gridPlan(
  slots: Map<string, GridSlot>,
  source: GridSlot,
  quantity: number,
  destination?: GridSlot,
): GridLeg[] {
  const routes = source.routes ?? [];
  const order = destination
    ? routes.filter((r) => r.id === destination.id)
    : [
        ...routes.filter((r) => r.quick && r.operation === 'merge'),
        ...routes.filter((r) => r.quick && r.operation === 'move'),
      ];
  const legs: GridLeg[] = [];
  for (const { id, operation } of order) {
    const target = slots.get(id);
    if (!target?.enabled || target === source) continue;
    if ((operation === 'move') !== (target.quantity === 0)) continue;
    const swap = operation === 'swap';
    if (
      swap &&
      (quantity !== source.quantity ||
        quantity > target.capacity ||
        target.quantity > source.capacity)
    )
      continue;
    const amount = swap ? quantity : Math.min(quantity, target.capacity - target.quantity);
    if (amount <= 0) continue;
    legs.push({ endpoint: target.endpoint, operation, quantity: amount });
    quantity -= amount;
    if (!quantity) break;
  }
  return legs;
}

function gridCards(
  frame: GridFrame,
  size: readonly number[],
  anchor: readonly number[] | null,
  slot?: GridSlot,
) {
  if (!frame.card || !slot || !anchor) return [];
  const ids = slot.comparison ? [slot.id, slot.comparison] : [slot.id];
  const [width, height] = size;
  const vertical = frame.card[0] * ids.length > width && frame.card[1] * ids.length <= height;
  const w = Math.min(frame.card[0], width / (vertical ? 1 : ids.length));
  const h = Math.min(frame.card[1], height / (vertical ? ids.length : 1));
  const fit = (p: number, span: number, limit: number) =>
    Math.max(0, Math.min(p + span <= limit ? p : p - span, limit - span));
  const x = fit(anchor[0], w * (vertical ? 1 : ids.length), width);
  const y = fit(anchor[1], h * (vertical ? ids.length : 1), height);
  return ids.map((id, i) => ({
    id,
    bounds: [x + (vertical ? 0 : w * i), y + (vertical ? h * i : 0), w, h] as const,
  }));
}

type GridAction = Extract<UxEvent, { kind: 'action' }>;
function gridChoice(frame: GridFrame, intent: { number: number } | { wheel: number }) {
  const bar = frame.hotbar;
  if ('number' in intent)
    return intent.number >= 1 && intent.number <= 9 ? bar[intent.number - 1] : undefined;
  if (frame.scrolling || !intent.wheel || !bar.length) return;
  const index = bar.findIndex((id) => frame.snapshot.some((s) => s.id === id && s.selected));
  const start = index < 0 ? (intent.wheel > 0 ? -1 : 0) : index;
  return bar[(((start + intent.wheel) % bar.length) + bar.length) % bar.length];
}

class GridUpdate {
  readonly slots: Map<string, GridSlot>;
  held: GridHeld | null;
  session: { -readonly [K in keyof UxSession<GridCommand>]: UxSession<GridCommand>[K] };
  readonly size: readonly [number, number];
  readonly consumed: string[] = [];
  readonly captures: UxStep<GridCommand>['captures'][number][] = [];
  readonly requests: UxStep<GridCommand>['requests'][number][] = [];
  readonly results: UxStep<GridCommand>['results'][number][] = [];

  constructor(
    readonly previous: SlotGrid,
    readonly frame: GridFrame,
  ) {
    this.slots = new Map(frame.snapshot.map((s) => [s.id, s]));
    this.held = previous.held;
    this.session = { ...previous.session };
    this.size = this.route([]).size;
  }
  logical([x, y]: readonly [number, number]) {
    const {
      insets: [left, top],
      scale,
    } = this.frame.viewport;
    return [(x - left) / scale, (y - top) / scale] as const;
  }
  // Intermediate folds share the input tick. Publish it once, with the final paint.
  route(events: UxEvent[]) {
    const step = stepUxSession<GridCommand>(
      { ...this.session, tick: this.previous.session.tick },
      { ...this.frame, bindings: [], events },
    );
    this.session = { ...step.session };
    this.captures.push(...step.captures);
    this.requests.push(...step.requests);
    this.results.push(...step.results);
    return step.presentation;
  }
  at(point?: readonly [number, number]) {
    if (!point) return this.session.focus ? this.slots.get(this.session.focus.id) : undefined;
    const [x, y] = this.logical(point);
    if (x < 0 || y < 0 || x >= this.size[0] || y >= this.size[1]) return;
    for (let i = this.frame.snapshot.length - 1; i >= 0; i--) {
      const s = this.frame.snapshot[i];
      const [u, v, w, h] = s.bounds;
      if (x >= u && y >= v && x < u + w && y < v + h) return s;
    }
  }
  source() {
    if (!this.held) return;
    const s = this.slots.get(this.held.id);
    const e = this.held.endpoint;
    if (
      s?.enabled &&
      s.stack === this.held.stack &&
      s.endpoint.resource === e.resource &&
      s.endpoint.generation === e.generation &&
      s.endpoint.slot === e.slot
    )
      return s;
  }
  cancel() {
    if (this.session.capture) this.captures.push({ kind: 'cancel', owner: this.session.capture });
    this.session.capture = null;
    this.held = null;
  }
  submit(s: GridSlot, command: GridCommand) {
    const { revision, ...address } = s.endpoint;
    const request = {
      kind: 'commit' as const,
      view: this.session.view,
      requestId: this.session.nextId++,
      ...address,
      expectedRevision: revision,
      command,
    };
    this.session.open = [{ request, reconciling: false }];
    this.requests.push(request);
  }
  release() {
    if (this.session.capture) this.captures.push({ kind: 'release', owner: this.session.capture });
    this.session.capture = null;
  }
  transfer(s: GridSlot, quantity: number, target?: GridSlot) {
    const legs = gridPlan(this.slots, s, quantity, target);
    if (!legs.length) return this.cancel();
    this.release();
    this.submit(s, { kind: 'transfer', legs });
  }
  gesture(event: GridAction, intent: 'primary' | 'secondary' | 'quick', target?: GridSlot) {
    const { device, action, phase } = event;
    const owner = this.session.capture;
    if (phase === 'cancel') return this.cancel();
    if (owner ? phase !== 'release' : phase === 'release') return;
    if (!target?.enabled) return this.cancel();
    this.session.focus = { id: target.id, endpoint: target.endpoint };
    if (owner?.id === target.id) return this.release();
    if (this.held) {
      const s = this.source();
      if (!s || s === target || intent === 'quick') return this.cancel();
      return this.transfer(s, !owner && intent === 'secondary' ? 1 : this.held.quantity, target);
    }
    if (target.stack === null || !target.quantity) return;
    if (intent === 'quick') return this.transfer(target, target.quantity);
    this.held = {
      ...this.session.focus,
      endpoint: target.endpoint,
      stack: target.stack,
      device,
      quantity: intent === 'secondary' ? Math.ceil(target.quantity / 2) : target.quantity,
    };
    if (phase === 'press') {
      this.session.capture = { ...this.session.focus, device, action };
      this.captures.push({ kind: 'take', owner: this.session.capture });
    }
  }
  select(event: GridAction, intent: { number: number } | { wheel: number }) {
    if (this.held || event.phase === 'release' || event.phase === 'cancel') return;
    const id = gridChoice(this.frame, intent);
    const s = id === undefined ? undefined : this.slots.get(id);
    if (s?.enabled && !s.selected) this.submit(s, { kind: 'select' });
  }
  action(event: GridAction) {
    if (event.edge <= this.session.edge || this.session.mode === 'disposed') return;
    this.session.edge = event.edge;
    if (this.session.mode !== 'active') return;
    const intent = this.frame.bindings.find((b) => b.action === event.action)?.command;
    const target = this.at(event.point);
    if (
      !this.session.capture &&
      (intent === undefined || (!this.held && !target && typeof intent === 'string'))
    )
      return;
    this.consumed.push(event.action);
    const owner = this.session.capture;
    if (owner && owner.device !== event.device) return;
    if (intent === 'cancel') return this.cancel();
    if (owner && owner.action !== event.action) return;
    if (intent === undefined || (owner && typeof intent === 'object')) return this.cancel();
    if (this.session.open.length) return;
    if (typeof intent === 'object') return this.select(event, intent);
    this.session.pointer = event.point ? { device: event.device, point: event.point } : null;
    this.gesture(event, intent, target);
  }
  external(event: Exclude<UxEvent, GridAction>) {
    if (event.kind === 'move') {
      if (
        this.session.mode === 'active' &&
        (!this.session.capture || this.session.capture.device === event.device)
      )
        this.session.pointer = { device: event.device, point: event.point };
      return;
    }
    const pending = this.session.open[0]?.request;
    const before = this.results.length;
    const owner = this.session.capture;
    this.route([event]);
    if (event.kind === 'focus') this.session.pointer = null;
    if (
      (owner && !this.session.capture) ||
      this.session.mode !== 'active' ||
      event.kind === 'pop' ||
      event.kind === 'push' ||
      (event.kind === 'disconnect' && this.held?.device === event.device)
    )
      this.held = null;
    if (!this.held || !pending || this.results.length === before) return;
    const s = this.source();
    const cmd = pending.command;
    const remaining = this.held.quantity - (cmd.kind === 'transfer' ? cmd.legs[0].quantity : 0);
    this.held =
      this.results[before].status === 'accepted' &&
      s &&
      s.endpoint.revision > pending.expectedRevision &&
      remaining > 0 &&
      remaining <= s.quantity
        ? { ...this.held, endpoint: s.endpoint, quantity: remaining }
        : null;
  }
  run() {
    if (
      this.held &&
      this.source()?.endpoint.revision !== this.held.endpoint.revision &&
      !this.session.open.length
    )
      this.cancel();
    for (const event of this.frame.events) {
      if (event.kind === 'action') this.action(event);
      else this.external(event);
    }
    return paintGrid(this);
  }
}
function gridSelection(
  frame: GridFrame,
  pending?: UxSession<GridCommand>['open'][number]['request'],
) {
  if (pending?.command.kind !== 'select') return;
  return frame.snapshot.find(
    (s) =>
      s.enabled &&
      s.endpoint.slot === pending.slot &&
      s.endpoint.resource === pending.resource &&
      s.endpoint.generation === pending.generation &&
      s.endpoint.revision === pending.expectedRevision &&
      frame.hotbar.includes(s.id),
  );
}
function paintGrid(work: GridUpdate) {
  const { frame, slots, held, consumed, captures, requests, results, size } = work;
  const paint = work.route([]);
  const { session } = work;
  const origin = work.source();
  const ghost =
    held && origin?.endpoint.revision === held.endpoint.revision && origin.quantity >= held.quantity
      ? held
      : null;
  const pointer = session.pointer?.point;
  const target = session.mode === 'active' ? work.at(pointer) : undefined;
  const anchor = pointer
    ? work.logical(pointer)
    : target
      ? ([
          target.bounds[0] + target.bounds[2] / 2,
          target.bounds[1] + target.bounds[3] / 2,
        ] as const)
      : null;
  const pending = session.open[0]?.request;
  const choice = gridSelection(frame, pending);
  const controls = paint.controls.map((c) => {
    const s = slots.get(c.id)!;
    const selected = choice && frame.hotbar.includes(s.id) ? s === choice : !!s.selected;
    return {
      ...s,
      states: c.states,
      selected,
      quantity: s.quantity - (ghost && origin === s ? ghost.quantity : 0),
    };
  });
  const cards = !ghost && target?.enabled ? gridCards(frame, size, anchor, target) : [];
  return {
    grid: { session, held },
    consumed,
    captures,
    requests,
    results,
    presentation: { ...paint, controls, ghost, anchor, cards },
  };
}

/** Fold ordered actions over one immutable host snapshot. Only a matching accepted
 * receipt with a refreshed stack can carry a remainder into the next placement. */
export function stepSlotGrid(previous: SlotGrid, frame: GridFrame) {
  return new GridUpdate(previous, frame).run();
}
