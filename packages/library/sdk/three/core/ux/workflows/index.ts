import { createSlotGrid, stepSlotGrid } from '../grid';
import type { GridFrame, GridSlot, SlotGrid } from '../grid';
import type { InputFocus, FocusRoute } from '../focus';
import { createUxSession, stepUxSession, uxMutation } from '../../../../spec/ux/session';
import type { UxResource, UxResult, UxSession, UxEndpoint } from '../../../../spec/ux/contract';

export interface RadialSector {
  readonly action: string;
  readonly enabled: boolean;
}

/** Clockwise from north in screen coordinates. Feed routed edges synchronously,
 * then sample once each tick (including blur). The existing HUD or modal owns
 * the gesture so Escape cancels it without popping the underlying layer. */
export class HoldSelector {
  private hold?: { device: string; start: number; sector?: number };
  constructor(
    readonly action: string,
    readonly threshold: number,
    readonly deadZone: number,
    readonly hysteresis: number,
  ) {}
  get selected() {
    return this.hold?.sector;
  }
  update(
    focus: InputFocus,
    now: number,
    direction: readonly [number, number],
    sectors: readonly RadialSector[],
    route?: FocusRoute,
  ) {
    const e = route?.event;
    if (e?.action === this.action && e.phase === 'press' && focus.capture(e.device, e.action))
      this.hold = { device: e.device, start: now };
    const h = this.hold;
    if (!h) return;
    const release = e?.device === h.device && e.action === this.action && e.phase === 'release';
    if (!release && focus.pointerOwner !== h.device) {
      this.hold = undefined;
      return;
    }
    const open = now - h.start >= this.threshold;
    if (open) h.sector = this.pick(direction, sectors.length, h.sector);
    if (!release) return { open };
    this.hold = undefined;
    const choice = h.sector === undefined ? undefined : sectors[h.sector];
    return {
      open: false,
      action: !open ? this.action : choice?.enabled ? choice.action : undefined,
    };
  }
  private pick([x, y]: readonly [number, number], n: number, last?: number) {
    if (!n || !Number.isFinite(x) || !Number.isFinite(y) || Math.hypot(x, y) <= this.deadZone)
      return;
    const width = (2 * Math.PI) / n;
    const angle = Math.atan2(x, -y);
    if (last !== undefined && last < n) {
      const delta = angle - last * width;
      if (Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta))) <= width / 2 + this.hysteresis)
        return last;
    }
    return (Math.floor(angle / width + 0.5) + n) % n;
  }
}

export interface CraftRecipe {
  readonly id: string;
  /** Host-authorized batch sizes, including station and inventory constraints. */
  readonly counts: readonly number[];
  readonly inputs: readonly {
    id: string;
    units: number;
    available: number;
    reserved: number;
  }[];
}
export interface CraftJob {
  readonly id: string;
  readonly recipe: string;
  readonly start: number;
  readonly finish: number;
  readonly cancellable: boolean;
}
export interface Workstation {
  readonly endpoint: UxEndpoint & { slot: string };
  readonly recipes: readonly CraftRecipe[];
  /** Host order. Omit completed jobs only after an authoritative update. */
  readonly jobs: readonly CraftJob[];
}
export type CraftCommand =
  { kind: 'enqueue'; recipe: string; count: number } | { kind: 'cancel'; job: string };

/** Retain this request lane when hiding the station. Supply the host clock
 * (frozen if simulation is paused), never elapsed presentation frames. */
export class CraftQueue {
  private session: UxSession<CraftCommand>;
  constructor(view: string) {
    this.session = createUxSession(view);
  }
  step(
    tick: number,
    station: Workstation,
    now: number,
    count: number,
    receipts: readonly UxResult[],
    command?: CraftCommand,
  ) {
    const { session, requests, results } = stepUxSession(this.session, {
      tick,
      events: receipts,
      snapshot: [],
      bindings: [],
      viewport: { width: 0, height: 0, scale: 1, insets: [0, 0, 0, 0] },
    });
    this.session = session;
    const jobs = station.jobs.map((j) => {
      const remaining = Math.max(0, j.finish - Math.max(now, j.start));
      return {
        ...j,
        remaining,
        progress: remaining ? 1 - remaining / (j.finish - j.start) : 1,
        cancellable: j.cancellable && remaining > 0,
      };
    });
    const recipes = station.recipes.map((r) => ({
      ...r,
      inputs: r.inputs.map((i) => ({
        ...i,
        missing: Math.max(0, i.units * count - i.available),
      })),
    }));
    const effects = [...requests];
    if (
      command &&
      !session.open.length &&
      (command.kind === 'cancel'
        ? jobs.some((j) => j.id === command.job && j.cancellable)
        : command.count > 0 &&
          recipes.some((r) => r.id === command.recipe && r.counts.includes(command.count)))
    ) {
      const next = { ...session };
      const request = uxMutation(next, station.endpoint, command);
      this.session = { ...next, open: [{ request, reconciling: false }] };
      effects.push(request);
    }
    return {
      jobs,
      recipes,
      requests: effects,
      results,
      pending: !!this.session.open.length,
    };
  }
}

/** Filter before laying out cells. Supply host-localized search keys and sort
 * order. Equal ranks preserve the original route order. */
export function visibleSlots(
  slots: readonly GridSlot[],
  describe: (s: GridSlot) => { name: string; category: string; rank: number },
  search: string,
  category?: string,
) {
  const term = search.toLowerCase();
  return slots
    .map((slot) => ({ slot, ...describe(slot) }))
    .filter(
      (s) =>
        (category === undefined || s.category === category) && s.name.toLowerCase().includes(term),
    )
    .sort((a, b) => a.rank - b.rank)
    .map((s) => s.slot);
}
type PairSlot = Pick<GridSlot, 'id' | 'stack' | 'endpoint' | 'quantity'>;
export interface TakeOutcome {
  id: string;
  moved: number;
  remaining: number;
  reason?: 'capacity' | 'unavailable' | 'stale' | 'refused' | 'cancelled';
}
function pairResource(a: UxResource, b: UxResource) {
  return a.resource === b.resource && a.generation === b.generation;
}
function pairSlot(a: PairSlot, b: PairSlot) {
  return (
    a.id === b.id && pairResource(a.endpoint, b.endpoint) && a.endpoint.slot === b.endpoint.slot
  );
}

/** One grid for both panes. Feed fresh frames of routed actions. Pass no
 * access when permission, lifetime or range fails. Explicitly reopen with
 * a new view after draining receipts. Keep the complete pair for take-all. */
export class ContainerPair {
  private grid: SlotGrid;
  private selected?: PairSlot;
  private queue: PairSlot[] = [];
  private pending?: { slot: PairSlot; amount: number };
  private edge = 0;
  private last = -1;
  private closed = false;
  readonly outcomes: TakeOutcome[] = [];
  constructor(
    view: string,
    readonly bag: UxResource,
    readonly chest: UxResource,
  ) {
    this.grid = createSlotGrid(view);
  }
  reopen(view: string) {
    if (!this.closed || this.grid.session.open.length || view === this.grid.session.view)
      return false;
    this.grid = createSlotGrid(view);
    this.closed = false;
    this.last = -1;
    return true;
  }
  private finish(slot: PairSlot, moved: number, reason?: TakeOutcome['reason']) {
    this.outcomes.push({
      id: slot.id,
      moved,
      remaining: slot.quantity - moved,
      reason,
    });
  }
  private next(snapshot: readonly GridSlot[]) {
    const item = this.queue.shift();
    if (!item) return;
    const slot = snapshot.find((s) => pairSlot(s, item));
    if (!slot || slot.stack !== item.stack || slot.quantity !== item.quantity) {
      this.finish(item, 0, 'stale');
      return;
    }
    const routes = slot.routes?.filter((r) =>
      snapshot.some((t) => t.id === r.id && t.enabled && pairResource(t.endpoint, this.bag)),
    );
    if (!slot.enabled || !routes?.some((r) => r.quick && r.operation !== 'swap')) {
      this.finish(slot, 0, 'unavailable');
      return;
    }
    return { ...slot, routes };
  }
  private prepare(frame: GridFrame, access: UxResource | null, take?: readonly string[]) {
    const { snapshot } = frame;
    if (
      !access ||
      !pairResource(access, this.chest) ||
      frame.events.some((e) => e.kind === 'dispose')
    ) {
      this.closed = true;
      this.queue = [];
    }
    if (
      take &&
      !this.closed &&
      !this.queue.length &&
      !this.grid.held &&
      !this.grid.session.open.length
    ) {
      this.outcomes.length = 0;
      this.queue = snapshot.filter(
        (s) =>
          s.stack !== null &&
          s.quantity > 0 &&
          pairResource(s.endpoint, this.chest) &&
          take.includes(s.id),
      );
    }
    const bulk = !!this.queue.length || !!this.pending;
    return bulk;
  }
  private schedule(frame: GridFrame, bulk: boolean) {
    const { snapshot } = frame;
    const events: GridFrame['events'][number][] = [];
    const restore = snapshot.find((s) => s.enabled && this.selected && pairSlot(s, this.selected));
    if (this.closed) events.push({ kind: 'dispose' });
    else if (restore && this.grid.session.focus?.id !== restore.id)
      events.push({ kind: 'focus', control: restore.id });
    for (const event of frame.events) {
      if (event.kind !== 'action') events.push(event);
      else if (event.edge > this.last) {
        this.last = event.edge;
        if (!bulk) events.push({ ...event, edge: this.edge++ });
      }
    }
    const source =
      !this.pending &&
      this.grid.session.mode === 'active' &&
      !events.some((e) => e.kind === 'blur' || e.kind === 'push')
        ? this.next(snapshot)
        : undefined;
    if (source) {
      events.push(
        { kind: 'focus', control: source.id },
        {
          kind: 'action',
          action: 'quick',
          device: 'bulk',
          phase: 'activate',
          edge: this.edge++,
        },
      );
      if (restore) events.push({ kind: 'focus', control: restore.id });
    }
    return { source, events };
  }
  step(
    frame: GridFrame,
    access: UxResource | null,
    take?: readonly string[],
  ): ReturnType<typeof stepSlotGrid> & { closed: boolean; busy: boolean } {
    const { snapshot } = frame;
    const bulk = this.prepare(frame, access, take);
    const { source, events } = this.schedule(frame, bulk);
    const step = stepSlotGrid(this.grid, {
      ...frame,
      events,
      bindings: source ? [{ action: 'quick', command: 'quick' }] : frame.bindings,
      snapshot: source ? snapshot.map((s) => (s.id === source.id ? source : s)) : snapshot,
    });
    this.grid = step.grid;
    if (!bulk && step.presentation.focus)
      this.selected = snapshot.find((s) => s.id === step.presentation.focus);
    if (source) {
      const request = step.requests[0];
      if (request?.kind === 'commit' && request.command.kind === 'transfer')
        this.pending = {
          slot: source,
          amount: request.command.legs.reduce((n, l) => n + l.quantity, 0),
        };
      else this.finish(source, 0, 'capacity');
    }
    const result = step.results[0];
    if (this.pending && result) {
      const { slot, amount } = this.pending;
      if (result.status === 'accepted')
        this.finish(slot, amount, amount < slot.quantity ? 'capacity' : undefined);
      else if (result.status !== 'pending' && result.status !== 'unknown')
        this.finish(slot, 0, result.status);
      this.pending = undefined;
    }
    return {
      ...step,
      closed: this.closed,
      busy: !!this.queue.length || !!this.pending,
    };
  }
}
