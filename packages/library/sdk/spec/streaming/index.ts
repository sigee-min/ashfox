/** Observable regional streaming decisions. Native clients own budgets, tasks and storage. */
import { regionalTileKey, type RegionalHeader, type RegionalScene } from '../regionalIndex.ts';

type XZ = readonly [x: number, z: number];
type Spawn = Pick<RegionalHeader, 'tileBlocks' | 'bounds'> & {
  /** Scene coordinates are already blocks from the terrain centre, including negative fractions. */
  readonly position: RegionalScene['start']['position'];
  /** Only chunks proven necessary for the initial step, its support or a required exterior. */
  readonly dependencies?: readonly {
    readonly chunk: XZ;
    readonly reason: 'sweep' | 'support' | 'exterior';
  }[];
};

const inside = (b: Spawn['bounds'], x: number, z: number) =>
  x >= b.minTx && x < b.maxTx && z >= b.minTz && z < b.maxTz;

/** Finest keys in Z then X order. Empty means the start itself is outside the authored world. */
export function spawnRing({ tileBlocks, bounds, position, dependencies }: Spawn): string[] {
  const cx = Math.floor(position[0] / tileBlocks);
  const cz = Math.floor(position[2] / tileBlocks);
  if (!inside(bounds, cx, cz)) return [];
  const keys: string[] = [];
  for (let z = cz - 2; z <= cz + 2; z++) {
    for (let x = cx - 2; x <= cx + 2; x++) {
      if (!inside(bounds, x, z)) continue;
      const near = Math.max(Math.abs(x - cx), Math.abs(z - cz)) <= 1;
      if (near || dependencies?.some(({ chunk }) => chunk[0] === x && chunk[1] === z))
        keys.push(regionalTileKey(0, x, z));
    }
  }
  return keys;
}

/** Advance epoch on turns, teleports, rebases and replacement, even on a return to the same eye. */
type Demand = Pick<RegionalHeader, 'revision'> & { readonly epoch: number };
const sameDemand = (a: Demand, b: Demand) => a.revision === b.revision && a.epoch === b.epoch;

type Entry = {
  readonly spawn: Spawn;
  readonly indoor?: { readonly room: string; readonly exits: readonly string[] };
  readonly request: Demand;
  readonly current: Demand;
  readonly previous: Demand | null;
  /** Observations of completed work only. A terminal fault names the missing asset and cause. */
  readonly observations: readonly (Demand & {
    readonly verified: readonly string[];
    readonly fault?: { readonly dependency: string; readonly reason: string };
  })[];
  /** Monotonic time since request, with a finite deadline fixed when the host starts the open. */
  readonly elapsedMs: number;
  readonly deadlineMs: number;
  readonly mode: 'interactive' | 'capture';
  /** Every cell touched by the proposed movement in block X,Z, including its support footprint. */
  readonly sweep: readonly XZ[];
};

const essentials = (keys: readonly string[], indoor: Entry['indoor']) => {
  const required = keys.flatMap((key) =>
    ['collision', 'support', 'exterior', 'materials'].map((kind) => `${kind}:${key}`),
  );
  if (indoor) required.push(`room:${indoor.room}`, ...indoor.exits.map((id) => `exit:${id}`));
  return required;
};

/**
 * Evaluate on changes and at the deadline. Failure and cancellation end this request.
 * Collision is exact. Support includes terrain, water or floor as applicable. Exterior includes
 * every required silhouette. Materials include all visible bindings. A room includes its actual floor,
 * interior and collision. Each exit includes the crossing and support on the far side.
 * Coarse and occluded each certify the entire remaining view, the latter by authored atmosphere.
 * Frame means presented with those dependencies. Settled means all selected detail is drawn.
 * Probe means an accepted control movement with collision checked. A clear cell has exact
 * support and swept clearance for this movement.
 */
export function observeEntry(input: Entry) {
  const { current, request, previous, spawn, indoor, observations, mode } = input;
  const keep = { coverage: previous, travel: false };
  if (!sameDemand(current, request)) return { ...keep, status: 'cancelled' };
  const ring = spawnRing(spawn);
  if (!ring.length) return { ...keep, status: 'failed', dependency: 'spawn', reason: 'outside' };
  const active = observations.filter((o) => sameDemand(current, o));
  const verified = new Set(active.flatMap((o) => o.verified));
  const required = essentials(ring, indoor);
  required.push('view', 'frame');
  if (mode === 'interactive') required.push('control', 'probe');
  else required.push('settled');
  const fault = active.find((o) => o.fault && required.includes(o.fault.dependency))?.fault;
  if (fault) return { ...keep, status: 'failed', ...fault };
  const dependency = required.find((key) =>
    key === 'view' ? !verified.has('coarse') && !verified.has('occluded') : !verified.has(key),
  );
  if (dependency) {
    return input.elapsedMs >= input.deadlineMs
      ? { ...keep, status: 'failed', dependency, reason: 'deadline' }
      : { ...keep, status: 'waiting', dependency };
  }
  const travel =
    mode === 'interactive' &&
    input.sweep.length > 0 &&
    input.sweep.every(
      ([x, z]) =>
        inside(spawn.bounds, Math.floor(x / spawn.tileBlocks), Math.floor(z / spawn.tileBlocks)) &&
        verified.has(`clear:${x}/${z}`),
    );
  return { coverage: current, travel, status: 'ready' };
}

type Work = Demand & {
  /** Unique ASCII chunk key, with a stable asset or room suffix when the chunk has multiple needs. */
  readonly id: string;
  readonly movement: boolean;
  readonly frustum: boolean;
  /** Projected screen error in pixels, then distance to the closest point in blocks. */
  readonly projected: number;
  readonly distance: number;
  /** Admission opportunities passed while continuously eligible. */
  readonly age: number;
};

/**
 * After the ring, overdue work goes oldest first. Its waiting time survives reprioritization.
 * Equal ages there use the same ordering as fresh work. Filter before applying the host's
 * available places, including when a decode finishes after a change of demand.
 */
export function nextDemand(input: {
  readonly current: Demand;
  readonly work: readonly Work[];
  /** Finite host bound in admission opportunities before oldest-first service. */
  readonly maxWait: number;
  readonly places: number;
}) {
  const overdue = (w: Work) => (w.age >= input.maxWait ? w.age + 1 : 0);
  return input.work
    .filter((w) => sameDemand(input.current, w))
    .sort(
      (a, b) =>
        overdue(b) - overdue(a) ||
        Number(b.movement) - Number(a.movement) ||
        Number(b.frustum) - Number(a.frustum) ||
        b.projected - a.projected ||
        a.distance - b.distance ||
        (a.id < b.id ? -1 : Number(a.id > b.id)),
    )
    .slice(0, input.places)
    .map((w) => w.id);
}
