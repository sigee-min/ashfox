import type { UxViewport } from '../../../../spec/ux/contract';

export interface FeedbackStatus {
  readonly id: string;
  readonly stack: number;
  readonly priority: number;
  /** Exclusive host tick. Omit for persistent survival slots. */
  readonly expires?: number;
}
export interface FeedbackFrame {
  readonly viewport: UxViewport;
  readonly tick: number;
  /** Current camera yaw in radians, zero facing -Z. */
  readonly yaw: number;
  readonly status: readonly FeedbackStatus[];
  readonly health: number;
  readonly threshold: number;
  readonly reducedMotion?: boolean;
  readonly highContrast?: boolean;
  readonly opacity?: number;
}
interface PickupRow {
  id: string;
  stack: number;
  first: number;
  last: number;
}
interface DamageCue {
  id: number;
  tick: number;
  angle: number;
  severity: number;
}

/** One view. Feed confirmed events in a shared increasing ID space. Allow
 * reordering within 128 IDs and permanently retire older IDs, even after expiry.
 * Use the host's simulation rate and ticks, including while paused. */
export class Feedback {
  private seen = new Map<number, number>();
  private newest = -1;
  private tick = 0;
  private pickups: PickupRow[] = [];
  private hits: DamageCue[] = [];
  private disposed = false;
  constructor(private readonly rate: number) {
    if (!Number.isFinite(rate) || rate <= 0)
      throw new RangeError('Expected positive ticks per second');
  }
  private accept(id: number) {
    if (
      this.disposed ||
      !Number.isSafeInteger(id) ||
      id < 0 ||
      id <= this.newest - 128 ||
      this.seen.get(id % 128) === id
    )
      return false;
    this.newest = Math.max(this.newest, id);
    this.seen.set(id % 128, id);
    return true;
  }
  /** Use the same item key only for stack-compatible rewards. */
  pickup(id: number, tick: number, item: string, stack: number) {
    if (!this.accept(id) || tick + 3 * this.rate <= this.tick) return;
    const row = this.pickups.find(
      (r) => r.id === item && Math.max(tick, r.last) - Math.min(tick, r.first) <= this.rate,
    );
    if (row) {
      row.stack += stack;
      row.first = Math.min(row.first, tick);
      row.last = Math.max(row.last, tick);
    } else this.pickups.push({ id: item, stack, first: tick, last: tick });
    this.pickups.sort((a, b) => b.last - a.last);
    this.pickups.length = Math.min(4, this.pickups.length);
  }
  /** XZ vector from player to attacker. Severity is host-normalized. */
  hit(id: number, tick: number, [x, z]: readonly [number, number], severity: number) {
    if (!this.accept(id) || (!x && !z) || tick + this.rate <= this.tick) return;
    this.hits.push({ id, tick, angle: Math.atan2(x, -z), severity });
    this.hits.sort((a, b) => b.tick - a.tick || b.severity - a.severity || b.id - a.id);
    this.hits.length = Math.min(4, this.hits.length);
  }
  private statuses(snapshot: readonly FeedbackStatus[], limit: number) {
    const slots: FeedbackStatus[] = [];
    for (const slot of snapshot) {
      if (slot.expires !== undefined && slot.expires <= this.tick) continue;
      const i = slots.findIndex((s) => s.priority < slot.priority);
      if (i < 0 && slots.length === limit) continue;
      slots.splice(i < 0 ? slots.length : i, 0, slot);
      if (slots.length > limit) slots.pop();
    }
    return slots;
  }
  private marker(
    p: DamageCue,
    i: number,
    frame: FeedbackFrame,
    x: number,
    y: number,
    size: number,
  ) {
    const angle = p.angle + frame.yaw;
    const radius = Math.min(72, size / 2 - 24) - i * 9;
    const dx = Math.sin(angle),
      dy = -Math.cos(angle);
    const side =
      Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'bottom' : 'top';
    const cx = x + dx * radius,
      cy = y + dy * radius;
    return {
      id: p.id,
      x: cx,
      y: cy,
      side,
      severity: p.severity,
      dim: !frame.highContrast && !frame.reducedMotion && this.tick - p.tick >= 0.75 * this.rate,
      bounds: {
        x: Math.round(cx - (side === 'left' ? 8 : side === 'right' ? 40 : 24)),
        y: Math.round(cy - (side === 'top' ? 8 : side === 'bottom' ? 40 : 24)),
        w: 48,
        h: side === 'top' ? 16 : 48,
      },
    };
  }
  /** Pass logical rectangles to the sprite screen with the viewport scale.
   * Bind ids to host icons and localized labels. Hit bounds use the standard
   * north arc and three flank anchors. x/y are the bearing for custom art. */
  present(frame: FeedbackFrame) {
    const { viewport: v, threshold, health, reducedMotion, highContrast } = frame;
    const [l, t, r, b] = v.insets;
    const x = l / v.scale,
      y = t / v.scale;
    const w = Math.max(0, (v.width - l - r) / v.scale),
      h = Math.max(0, (v.height - t - b) / v.scale);
    this.tick = Math.max(this.tick, frame.tick);
    this.pickups = this.pickups.filter((p) => p.last + 3 * this.rate > this.tick);
    this.hits = this.hits.filter((p) => p.tick + this.rate > this.tick);
    const rows = Math.max(0, Math.min(4, Math.floor((h - 128) / 56)));
    const width = Math.min(168, Math.floor((w - 4) / 2));
    const active = !this.disposed && width >= 24;
    const status = active ? this.statuses(frame.status, rows) : [];
    const warning = health <= threshold && !this.disposed && Math.min(w, h) >= 64;
    return {
      opacity: Math.max(0, Math.min(1, frame.opacity ?? 1)),
      highContrast: !!highContrast,
      vignette: warning ? { x, y, w, h } : undefined,
      pulse: warning && !reducedMotion && this.tick % (2 * this.rate) < this.rate / 2,
      field: active && h >= 24 ? { x, y: y + h - 24, w: Math.min(w, 360), h: 24 } : undefined,
      status: status.map((s, i) => ({
        id: s.id,
        stack: s.stack,
        x,
        y: y + i * 28,
        w: width,
        h: 24,
      })),
      pickups: this.pickups.slice(0, active ? rows : 0).map((p, i) => ({
        id: p.id,
        stack: p.stack,
        x: x + w - width,
        y: y + i * 28,
        w: width,
        h: 24,
      })),
      hits:
        Math.min(w, h) < 128
          ? []
          : this.hits.map((p, i) => this.marker(p, i, frame, x + w / 2, y + h / 2, Math.min(w, h))),
    };
  }
  dispose() {
    this.disposed = true;
    this.seen.clear();
    this.hits = [];
    this.pickups = [];
  }
}
