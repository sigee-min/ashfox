export const CUE_SEMANTICS = [
  'impact',
  'hitstop',
  'hit_window',
  'grip_window',
  'cancel_window',
  'i_frame',
  'projectile_release',
  'reload_insert',
] as const;
export type CueSemantic = (typeof CUE_SEMANTICS)[number];

export const TIMELINE_SEMANTICS = [
  ...CUE_SEMANTICS,
  'footstep',
  'sound_cue',
  'vfx_trigger',
  'event',
] as const;
export type TimelineSemantic = (typeof TIMELINE_SEMANTICS)[number];

export interface CueBoundary {
  readonly eventId: string;
  readonly phase: number;
  readonly edge: 'close' | 'open' | 'point';
  readonly semantic: TimelineSemantic;
  readonly kind: 'sound' | 'vfx' | 'event';
  readonly name: string;
  readonly anchor?: string;
  readonly foot?: string;
  readonly payload?: Readonly<Record<string, string | number | boolean>>;
}

export const isRestPurpose = (purpose?: MotionPurpose): boolean =>
  purpose === 'rest' || purpose === 'aim_rest';

export const MOTION_PURPOSES = [
  'action',
  'rest',
  'aim',
  'aim_rest',
  'stride',
  'symmetric_stride',
  'collapse',
] as const;
export type MotionPurpose = (typeof MOTION_PURPOSES)[number];

/** Right-handed, Y up. Translation is in local metres, positive yaw turns +Z toward +X. */
export interface LocalTravel {
  readonly translation: readonly [number, number, number];
  readonly radians: number;
}
export type TravelKey = LocalTravel & { readonly phase: number };
export interface TravelCurve {
  readonly residualMeters?: number;
  readonly durationSeconds: number;
  readonly axis: LocalTravel['translation'];
  readonly speed: number;
  readonly contacts: Readonly<Record<string, readonly { start: number; end: number }[]>>;
  readonly keys: readonly TravelKey[];
  readonly cycle: LocalTravel;
}

const vector = (v: unknown): v is LocalTravel['translation'] =>
  Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const transform = (t: Partial<LocalTravel> | undefined) =>
  vector(t?.translation) && Number.isFinite(t?.radians);

export const isTravelCurve = (value: unknown, duration: unknown): value is TravelCurve => {
  const c = value as TravelCurve | undefined;
  if (
    !c ||
    !Number.isFinite(duration) ||
    c.durationSeconds !== duration ||
    c.durationSeconds <= 0 ||
    !vector(c.axis) ||
    !Number.isFinite(c.speed) ||
    c.speed < 0 ||
    (c.residualMeters !== undefined &&
      (!Number.isFinite(c.residualMeters) || c.residualMeters < 0)) ||
    !transform(c.cycle)
  )
    return false;
  if (
    !Array.isArray(c.keys) ||
    c.keys.length < 2 ||
    !c.keys.every(
      (k, i) =>
        transform(k) &&
        Number.isFinite(k.phase) &&
        (i ? k.phase > c.keys[i - 1]!.phase : k.phase === 0),
    )
  )
    return false;
  const first = c.keys[0]!,
    last = c.keys[c.keys.length - 1]!;
  if (
    first.radians !== 0 ||
    Math.hypot(...first.translation) !== 0 ||
    last.phase !== 1 ||
    last.radians !== c.cycle.radians ||
    !c.cycle.translation.every((n, i) => n === last.translation[i])
  )
    return false;
  if (Math.abs(Math.hypot(...c.axis) - (c.speed ? 1 : 0)) > 1e-6) return false;
  return (
    !!c.contacts &&
    typeof c.contacts === 'object' &&
    !Array.isArray(c.contacts) &&
    Object.values(c.contacts).every(
      (ws) =>
        Array.isArray(ws) &&
        ws.every(
          (w) =>
            Number.isFinite(w?.start) &&
            w.start >= 0 &&
            Number.isFinite(w.end) &&
            w.end <= 1 &&
            w.start < w.end,
        ),
    )
  );
};
