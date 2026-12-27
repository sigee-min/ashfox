import * as THREE from 'three';
import type { AshfoxRuntime } from '../../../adapters/v185';

import type { DeltaWindow } from '../../../adapters/v185';
import type { InstanceId } from '../../../adapters/v185';
import type {
  CombatBody,
  CombatContact,
  CombatCue,
  CombatShot,
  HurtVolume,
} from '../../spec/gameplay/combat';
import type { SpatialHit } from '../../../adapters/v185';
import type { SpatialWorld } from '../../../adapters/v185';
import { combatArc, combatEntry, combatFlight } from './geometry';

type CombatWindow = {
  cue: CombatCue;
  start: number;
  end: number;
  shot?: CombatShot;
  repeat: boolean;
  seen: Set<number | string>;
  stopped: boolean;
};
type CombatCandidate = CombatContact & { window: CombatWindow; volume: number };
const combatCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const combatOrder = (a: CombatCandidate, b: CombatCandidate) =>
  a.time - b.time ||
  a.distance - b.distance ||
  Number(b.blocking) - Number(a.blocking) ||
  a.action.instance.generation - b.action.instance.generation ||
  a.action.generation - b.action.generation ||
  a.action.cycle - b.action.cycle ||
  combatCompare(a.action.eventId, b.action.eventId) ||
  (a.target?.generation ?? 0) - (b.target?.generation ?? 0) ||
  combatCompare(a.region, b.region) ||
  a.volume - b.volume;

type CombatArc = ReturnType<typeof combatArc>;
type CombatTarget = { body: CombatBody; zone: HurtVolume; arc: CombatArc };
type CombatSegment = {
  window: CombatWindow;
  volume: number;
  a: ReturnType<CombatArc['at']>;
  b: ReturnType<CombatArc['at']>;
  radius: number;
  lo: number;
  hi: number;
  start: number;
  period: number;
};

function combatParticipants(bodies: readonly CombatBody[]) {
  const excluded = new Set<string>(),
    targets: CombatTarget[] = [];
  const actors = new Map<number, CombatBody>();
  for (const body of bodies) {
    actors.set(body.instance.generation, body);
    excluded.add(body.instance.id);
    if (body.equipment) for (const id of body.equipment) excluded.add(id);
    for (const zone of body.hurt) targets.push({ body, zone, arc: combatArc(zone) });
  }
  return { actors, excluded, targets };
}
function combatMoment(s: CombatSegment, u: number) {
  const ray = s.window.shot?.kind === 'ray';
  return {
    time: ray ? s.window.start : s.start + s.period * (s.lo + (s.hi - s.lo) * u),
    distance: ray ? s.a.distanceTo(s.b) * u : 0,
  };
}
function combatMatch(w: CombatWindow, c: CombatCue) {
  const a = w.cue;
  return (
    a.instance.generation === c.instance.generation &&
    a.generation === c.generation &&
    a.cycle === c.cycle &&
    a.eventId === c.eventId
  );
}

/** Feed onCue deliveries, then step once after each fixed pose publication, even
 * during catch-up. Supply absolute cycle start in seconds at normal playback speed.
 * A false step publishes nothing. Retry the same interval with more budget or
 * complete residency. The host maps surface IDs to impact keys and decides whether
 * a projectile continues by returning true from visit. Melee stops at blockers.
 * Pass repeat=true for one observation per target per tick instead of per window.
 * For example, register sim.onCue(c => combat.cue(c, cycleOrigin(c), shotFor(c))).
 * After sim.advance(period) publish combat.step(start, start + period, bodies,
 * sim.world, hit => game.contact(hit)). Use hit.materialKey as PlayImpact.surface. */
export class Combat {
  private readonly windows: CombatWindow[] = [];
  private readonly candidates: CombatCandidate[] = [];
  private through = -Infinity;
  constructor(
    private readonly material: (surface: SpatialHit['surface']) => string = String,
    public tolerance = 0.0001,
    public maxSteps = 128,
  ) {}
  /** Capture only after contacts have been published for this interval. */
  settled(end: number, actors: Iterable<InstanceId>) {
    if (this.through !== end && (this.windows.length || this.through !== -Infinity)) return;
    const ids = new Map(Array.from(actors, (a) => [a.generation, a.id]));
    const rows: DeltaWindow[] = [];
    for (const w of this.windows) {
      const { instance, semantic, cycle, eventId } = w.cue;
      if (w.shot?.kind === 'ray' || w.stopped || w.start > end || w.end <= end) return;
      if (semantic !== 'hit_window' && semantic !== 'i_frame' && semantic !== 'projectile_release')
        return;
      const targets: string[] = [],
        features: string[] = [];
      for (const hit of w.seen) {
        if (typeof hit === 'string') features.push(hit);
        else if (ids.has(hit)) targets.push(ids.get(hit)!);
      }
      rows.push({
        id: instance.id,
        event: eventId,
        kind: semantic,
        cycle,
        start: w.start,
        repeat: w.repeat,
        targets,
        features,
        projectile: w.shot,
      });
    }
    return rows;
  }
  /** Remap consumed hits to fresh owners. Never dispatch the original release. */
  hydrate(
    rows: readonly DeltaWindow[],
    end: number,
    actors: ReadonlyMap<string, InstanceId>,
    plays: ReadonlyMap<string, number>,
  ) {
    if (this.windows.length || this.through !== -Infinity) return false;
    for (const w of rows) {
      const instance = actors.get(w.id),
        generation = plays.get(w.id);
      if (!instance || (!generation && !w.projectile)) return false;
      const seen = new Set<string | number>(w.features);
      for (const id of w.targets) {
        const a = actors.get(id);
        if (!a) return false;
        seen.add(a.generation);
      }
      const shot = w.projectile && { ...w.projectile, kind: 'ballistic' as const };
      this.windows.push({
        start: w.start,
        end: shot ? w.start + shot.lifetime : Infinity,
        repeat: w.repeat,
        shot,
        seen,
        stopped: false,
        cue: {
          instance,
          generation: shot ? 0 : generation!,
          cycle: w.cycle,
          eventId: w.event,
          semantic: w.kind,
          edge: shot ? 'point' : 'open',
          time: w.start,
          startSeconds: w.start,
          endSeconds: end,
        },
      });
    }
    this.through = end;
    return true;
  }
  cue(c: CombatCue, cycleStart: number, shot?: CombatShot, repeat = false) {
    if (c.endSeconds <= this.through) return;
    const release = c.semantic === 'projectile_release';
    if (
      release
        ? !shot || c.edge !== 'point'
        : c.semantic !== 'hit_window' && c.semantic !== 'i_frame'
    )
      return;
    const time = c.reason
      ? c.startSeconds
      : Math.max(c.startSeconds, Math.min(c.endSeconds, cycleStart + c.time));
    const w = this.windows.find((x) => combatMatch(x, c));
    if (w) {
      if (c.edge === 'close') w.end = Math.min(w.end, time);
      return;
    }
    if (!release && c.edge !== 'open') return;
    const projectile = release ? shot : undefined;
    const end = projectile?.kind === 'ballistic' ? time + projectile.lifetime : Infinity;
    this.windows.push({
      cue: c,
      start: time,
      end,
      shot: projectile,
      repeat,
      seen: new Set(),
      stopped: false,
    });
  }
  private immune(owner: number, t: number) {
    return this.windows.some(
      (w) =>
        w.cue.semantic === 'i_frame' &&
        w.cue.instance.generation === owner &&
        w.start <= t &&
        t < w.end,
    );
  }
  private moving(s: CombatSegment, t: CombatTarget) {
    const { window: w, lo, hi } = s;
    if (w.cue.instance.generation === t.body.instance.generation) return;
    const ray = w.shot?.kind === 'ray';
    const at = ray ? (w.start - s.start) / s.period : lo;
    const error = ray ? 0 : (t.arc.curvature * (hi - lo) ** 2) / 8;
    const hit = combatEntry(
      s.a,
      s.b,
      t.arc.at(at),
      t.arc.at(ray ? at : hi),
      s.radius + t.zone.radius + error,
    );
    if (!hit) return;
    const { u, center, normal } = hit;
    const moment = combatMoment(s, u);
    this.candidates.push({
      ...moment,
      window: w,
      volume: s.volume,
      action: w.cue,
      target: t.body.instance,
      region: t.zone.region,
      point: center.addScaledVector(normal, t.zone.radius).toArray(),
      normal: normal.toArray(),
      surface: t.zone.surface,
      materialKey: this.material(t.zone.surface),
      blocking: !!t.zone.blocking,
      immune: this.immune(t.body.instance.generation, moment.time),
    });
  }
  private solids(s: CombatSegment, world: SpatialWorld, excluded: Set<string>) {
    const v = s.b.clone().sub(s.a),
      travel = v.length();
    const result = world.query({
      origin: s.a.toArray(),
      probe: s.radius ? { kind: 'capsule', axis: [0, 0, 0], radius: s.radius } : { kind: 'point' },
      path: travel
        ? { kind: 'cast', travel, direction: v.normalize().toArray() }
        : { kind: 'overlap' },
      layers: ['terrain', 'bridge', 'structure', 'door', 'model'],
      exclude: s.window.cue.instance.id,
      limit: 16,
    });
    if (result.status !== 'hit' && result.status !== 'miss') return false;
    for (const h of result.hits) {
      if (excluded.has(h.entity)) continue;
      this.candidates.push({
        ...combatMoment(s, h.fraction),
        window: s.window,
        volume: s.volume,
        action: s.window.cue,
        region: h.id,
        point: [...h.point],
        normal: [...h.normal],
        surface: h.surface,
        materialKey: this.material(h.surface),
        blocking: true,
        immune: false,
      });
    }
    return true;
  }
  private sweep(
    w: CombatWindow,
    arcs: CombatArc[],
    start: number,
    period: number,
    targets: CombatTarget[],
    world: SpatialWorld | undefined,
    excluded: Set<string>,
  ) {
    const ray = w.shot?.kind === 'ray';
    const from = ray ? 0 : Math.max(0, (w.start - start) / period);
    const to = ray ? 1 : Math.min(1, (w.end - start) / period);
    if (to < from || w.end <= start) return true;
    const turn = ray ? 0 : targets.reduce((m, t) => Math.max(m, t.arc.curvature), 0);
    for (const [volume, arc] of arcs.entries()) {
      const n = Math.max(
        1,
        Math.ceil((to - from) * Math.sqrt((arc.curvature + turn) / (8 * this.tolerance))),
      );
      if (!(n <= this.maxSteps && arc.radius >= 0 && Number.isFinite(arc.radius))) return false;
      for (let i = 0; i < n; i++) {
        const lo = from + ((to - from) * i) / n,
          hi = from + ((to - from) * (i + 1)) / n;
        const s = {
          window: w,
          volume,
          a: arc.at(lo),
          b: arc.at(hi),
          radius: arc.radius + (arc.curvature * (hi - lo) ** 2) / 8,
          lo,
          hi,
          start,
          period,
        };
        if (!Number.isFinite(s.a.length() + s.b.length())) return false;
        if (world && !this.solids(s, world, excluded)) return false;
        for (const t of targets) this.moving(s, t);
      }
    }
    return true;
  }
  private publish(visit: (hit: CombatContact) => boolean) {
    this.candidates.sort(combatOrder);
    for (const hit of this.candidates) {
      const w = hit.window,
        key = hit.target?.generation ?? hit.region;
      if (w.stopped || hit.time >= w.end) continue;
      if (w.seen.has(key)) {
        if (!w.shot && hit.blocking) w.stopped = true;
        continue;
      }
      w.seen.add(key);
      const { window: _window, volume: _volume, ...contact } = hit;
      const proceed = visit(contact);
      if (w.shot ? !proceed : hit.blocking) w.stopped = true;
    }
  }
  step(
    start: number,
    end: number,
    bodies: readonly CombatBody[],
    world: SpatialWorld | undefined,
    visit: (hit: CombatContact) => boolean,
  ) {
    if (end <= this.through) return true;
    if (!(end > start && Number.isFinite(end - start))) return false;
    if (!(
      this.tolerance > 0 &&
      Number.isFinite(this.tolerance) &&
      Number.isSafeInteger(this.maxSteps) &&
      this.maxSteps > 0
    ))
      return false;
    if (!this.windows.length) {
      this.through = end;
      return true;
    }
    this.candidates.length = 0;
    const { excluded, targets, actors } = combatParticipants(bodies);
    for (const w of this.windows) {
      const actor = actors.get(w.cue.instance.generation);
      if (!actor || w.cue.semantic === 'i_frame' || w.start > end) continue;
      const arcs = w.shot
        ? [combatFlight(w.shot, start - w.start, end - start)]
        : actor.attacks.map(combatArc);
      if (!this.sweep(w, arcs, start, end - start, targets, world, excluded)) return false;
    }
    this.publish(visit);
    this.through = end;
    for (let i = this.windows.length - 1; i >= 0; i--) {
      const w = this.windows[i]!;
      if (
        !actors.has(w.cue.instance.generation) ||
        w.stopped ||
        w.end <= end ||
        w.shot?.kind === 'ray'
      )
        this.windows.splice(i, 1);
      else if (w.repeat) w.seen.clear();
    }
    return true;
  }
}

export function impactControls(
  hit: Extract<ReturnType<AshfoxRuntime['playImpact']>, { event: unknown }>,
  settings: { hitstop?: boolean; shake?: number; reducedMotion?: boolean },
  fraction = 0,
) {
  const {
    response,
    hz,
    event: { intensity, seed },
  } = hit;
  const age = hit.age(fraction);
  const stop = Math.min(0.09, response.hitstopTicks / hz);
  const simulationScale = settings.hitstop && intensity > 0 && age >= 0 && age < stop ? 0 : 1;
  const offset = new THREE.Vector2();
  const shake = response.shake;
  if (shake && settings.shake && !settings.reducedMotion && age >= 0) {
    const t = age / Math.min(0.2, shake.ticks / hz);
    if (t < 1) {
      const power =
        Math.min(0.035, shake.amplitude) *
        intensity *
        THREE.MathUtils.clamp(settings.shake, 0, 1) *
        (1 - t) ** 2;
      offset.set((seed & 1 ? 1 : -1) * Math.cos(t * 11) * power, Math.cos(t * 16) * power * 0.55);
    }
  }
  return { simulationScale, offset };
}
