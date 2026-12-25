import {
  ambienceBedContains,
  ambienceDistanceGain,
  ambienceVoicePriority,
  ambienceWeatherRegion,
  crossEnclosureOcclusion,
  outdoorBedOcclusion,
  projectPointToPolyline,
  type AmbienceVec3,
  type WorldAmbienceWire,
  type WorldAmbienceEmitter,
  type WorldAmbienceBed,
  type WorldAmbienceLayerWire,
  type WorldAmbienceEnclosure,
} from '../../spec/ambience';
import { AMBIENT_RAIN_CONDITION } from '../../spec/ambient';
import { WORLD_TIME_STAGES } from '../../spec/timeStages';

const RAIN_REGION = ambienceWeatherRegion(AMBIENT_RAIN_CONDITION);
type AmbienceSource = WorldAmbienceEmitter | WorldAmbienceBed;
interface AmbienceTrack {
  readonly source: AmbienceSource;
  readonly layer: WorldAmbienceLayerWire;
  readonly key: number;
}
interface AmbienceFrame {
  readonly point: AmbienceVec3;
  readonly room: number;
  readonly rain: number;
  readonly wind: number;
  readonly mask: number;
  readonly admits: (source: AmbienceSource) => boolean;
}
const ambienceCell = (n: number) => Math.floor(n / 32);
function ambienceGrid<T>() {
  const cells = new Map<string, T[]>();
  function insert(min: AmbienceVec3, max: AmbienceVec3, item: T, radius = 0) {
    for (let x = ambienceCell(min[0] - radius); x <= ambienceCell(max[0] + radius); x++) {
      for (let z = ambienceCell(min[2] - radius); z <= ambienceCell(max[2] + radius); z++) {
        const key = x + ',' + z;
        const entries = cells.get(key) ?? [];
        entries.push(item);
        cells.set(key, entries);
      }
    }
  }
  return {
    insert,
    at: ([x, , z]: AmbienceVec3) => cells.get(ambienceCell(x) + ',' + ambienceCell(z)) ?? [],
  };
}

function ambienceBounds(source: AmbienceSource) {
  if (!('shape' in source) || source.shape === 'box') return source;
  if (source.shape === 'point') return { min: source.position, max: source.position };
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of source.points) {
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], p[axis]);
      max[axis] = Math.max(max[axis], p[axis]);
    }
  }
  return { min, max };
}

export function ambiencePosition(source: AmbienceSource, point: AmbienceVec3): AmbienceVec3 {
  if (!('shape' in source)) return point;
  if (source.shape === 'point') return source.position;
  if (source.shape === 'polyline') return projectPointToPolyline(point, source.points).closest;
  const clamp = (axis: number) =>
    Math.min(source.max[axis], Math.max(source.min[axis], point[axis]));
  return [clamp(0), clamp(1), clamp(2)];
}

// Compiled beds are carved around rooms. Probe their exterior faces and merge
// neighboring pieces of the same preset so a doorway never doubles the bed.
function ambienceProbes([x, y, z]: AmbienceVec3, room: WorldAmbienceEnclosure): AmbienceVec3[] {
  const { min, max } = room;
  return [
    [min[0] - 0.001, y, z],
    [max[0] + 0.001, y, z],
    [x, y, min[2] - 0.001],
    [x, y, max[2] + 0.001],
  ];
}

// -1 is the wire's outdoor emitter index. Exterior beds have a distinct spec curve.
const exteriorBedBus = -2;
export function ambienceBusOcclusion(wire: WorldAmbienceWire, room: number, bus: number) {
  return bus === exteriorBedBus
    ? outdoorBedOcclusion(wire.enclosures[room]?.openness ?? null)
    : crossEnclosureOcclusion(room, bus, wire.enclosures);
}

function scoreAmbience(track: AmbienceTrack, frame: AmbienceFrame, wire: WorldAmbienceWire) {
  const { source, layer } = track;
  const { point, room, rain, wind, mask, admits } = frame;
  if (!(source.stageMask & layer.stageMask & mask) || !admits(source)) return;
  const bed = !('shape' in source);
  const enclosure = bed ? -1 : source.enclosure;
  const bus = bed ? exteriorBedBus : enclosure;
  const occlusion = ambienceBusOcclusion(wire, room, bus);
  const p = ambiencePosition(source, point);
  const distanceM = Math.hypot(point[0] - p[0], point[1] - p[1], point[2] - p[2]);
  const weather = rain * layer.rainCoupling + wind * layer.windCoupling;
  const wet = bed && source.region === RAIN_REGION ? rain : 1;
  const gain =
    source.gainScale *
    layer.gain *
    wet *
    (1 + weather) *
    ambienceDistanceGain(distanceM, layer.innerRadius, layer.outerRadius);
  const priority = ambienceVoicePriority({
    effectiveGain: gain * occlusion.gain,
    distanceM,
    outerRadiusM: layer.outerRadius,
    sameEnclosure: room === enclosure,
    weatherCoupled: weather > 0,
    isBed: bed,
  });
  return { track, gain, priority, occlusion, bus };
}
export type AmbienceChoice = NonNullable<ReturnType<typeof scoreAmbience>>;

function indexAmbience(wire: WorldAmbienceWire) {
  const rooms = ambienceGrid<number>();
  const sources = ambienceGrid<AmbienceTrack>();
  const beds = new Map<WorldAmbienceLayerWire, number>();
  let serial = 0;
  wire.enclosures.forEach(({ min, max }, i) => rooms.insert(min, max, i));
  for (const source of [...wire.emitters, ...wire.beds]) {
    const { min, max } = ambienceBounds(source);
    for (const layer of wire.presets[source.preset]?.layers ?? []) {
      const emitter = 'shape' in source;
      const key = emitter ? serial++ : (beds.get(layer) ?? serial++);
      if (!emitter) beds.set(layer, key);
      sources.insert(min, max, { source, layer, key }, emitter ? layer.outerRadius : 0);
    }
  }
  return { rooms, sources };
}
/** `holds` leaves out sources whose own conditions fail for the listener. */
export function createAmbienceMixer(
  wire: WorldAmbienceWire,
  holds: (source: AmbienceSource, point: AmbienceVec3, stage: string) => boolean = () => true,
) {
  const { rooms, sources } = indexAmbience(wire);
  const roomAt = (p: AmbienceVec3) =>
    rooms.at(p).find((i) => {
      const { min, max } = wire.enclosures[i];
      return p.every((v, k) => v >= min[k] && v <= max[k]);
    }) ?? -1;
  function rank(point: AmbienceVec3, stage: string, rain: number, wind: number) {
    const room = roomAt(point);
    const mask =
      1 <<
      Math.max(
        0,
        WORLD_TIME_STAGES.findIndex((s) => s === stage),
      );
    const admits = (source: AmbienceSource) => holds(source, point, stage);
    const frame = { point, room, mask, rain, wind, admits };
    const choices = new Map<number, AmbienceChoice>();
    function collect(track: AmbienceTrack) {
      const choice = scoreAmbience(track, frame, wire);
      if (choice && choice.priority > (choices.get(track.key)?.priority ?? 0))
        choices.set(track.key, choice);
    }
    for (const track of sources.at(point)) {
      if ('shape' in track.source || ambienceBedContains(track.source, point)) collect(track);
    }
    if (room >= 0) {
      for (const probe of ambienceProbes(point, wire.enclosures[room])) {
        for (const track of sources.at(probe)) {
          if (!('shape' in track.source) && ambienceBedContains(track.source, probe))
            collect(track);
        }
      }
    }
    return [...choices.values()].sort(
      (a, b) => b.priority - a.priority || a.track.key - b.track.key,
    );
  }
  return Object.assign(rank, { roomAt });
}
