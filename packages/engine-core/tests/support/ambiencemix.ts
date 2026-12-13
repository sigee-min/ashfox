import assert from 'node:assert/strict';
import { godotAmbience, vector } from './nativewire/godotmix';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import {
  ambienceVoicePriority,
  crossEnclosureOcclusion,
  projectPointToPolyline,
  type AmbienceVec3,
} from '../../../library/sdk/spec/ambience';

const origin = vector(0, 0, 0);
const layer = {
  sound: 'river',
  gain: 1,
  stageMask: 15,
  innerRadius: 1,
  outerRadius: 500,
  rainCoupling: 0,
  windCoupling: 0,
};
const source = { preset: 'river_flow', stageMask: 15, gainScale: 1 };
const point = { ...source, shape: 'point', position: [0, 0, 0], enclosure: -1 };
const box = (x: number) => ({ min: [x, -1, -1024], max: [x + 1024, 1, 1024] });
const list = (n: number) => Array.from({ length: n }, (_, i) => i);
function load(
  runtime: string,
  emitters: object[],
  layers = [layer],
  enclosures: object[] = [],
  beds: object[] = [],
) {
  const mix = godotAmbience(runtime);
  mix._init({ emitters, beds, enclosures, presets: { river_flow: { layers } } }, []);
  return mix;
}
const rank = (
  mix: ReturnType<typeof load>,
  limit: number,
  p = origin,
  eligible = (_key: number) => true,
) => mix.rank(p, mix.room_at(p), 'noon', 0, 'clear', limit, eligible);
const keys = (choices: { key: number }[]) => choices.map((c) => c.key);

function expansion(runtime: string) {
  const shared = load(
    runtime,
    list(1000).map(() => ({ ...point, position: [16, 0, 16] })),
    list(100).map(() => layer),
  );
  assert.equal(shared.counts._leaf, 1000);
  assert.deepEqual(rank(shared, 12, vector(600, 0, 16)), []);
  assert.equal(shared.counts.contains, 3);
  const mix = load(
    runtime,
    [point, point],
    [{ ...layer, outerRadius: 2 }, layer, { ...layer, stageMask: 1 }],
  );
  assert.deepEqual(keys(rank(mix, 12, vector(2, 0, 0))), [1, 4]);
  assert.deepEqual(keys(rank(mix, 2, origin, (key) => key !== 0)), [1, 3]);
  assert.deepEqual(rank(load(runtime, []), 12), []);
}

function separated(runtime: string, n: number) {
  const offsets = [0, -1024, ...list(n).map((i) => 4096 * (i + 1))];
  const enclosures = offsets.map((x) => ({ ...box(x), openness: 1, adjacent: [] }));
  const emitters = offsets.map((x) => ({ ...source, ...box(x), shape: 'box', enclosure: -1 }));
  const mix = load(runtime, emitters, [layer], enclosures);
  for (const x of [-1024, 0, 1024, 2048]) {
    const p = vector(x, 0, 1024);
    const before = mix.counts.contains;
    const room = offsets.findIndex((lo) => x >= lo && x <= lo + 1024);
    assert.equal(mix.room_at(p), room);
    const expected = offsets.flatMap((lo, i) => (x >= lo && x <= lo + 1024 ? [i] : []));
    assert.deepEqual(keys(mix.rank(p, room, 'noon', 0, 'clear', 12, () => true)), expected);
    assert.ok(mix.counts.contains - before < 8 * Math.log2(n) + 20);
  }
}

function bedCuts(runtime: string) {
  const room = { min: [-1, -1, -1], max: [1, 1, 1], openness: 1, adjacent: [] };
  const bed = { ...source, min: [1.0001, -1, -1], max: [2, 1, 1], clipPlanes: [] };
  const mix = load(
    runtime,
    [point],
    [layer],
    [room],
    [{ ...bed, gainScale: 0.3 }, bed, { ...bed, gainScale: 2, clipPlanes: [[1, 0, 0, 0]] }],
  );
  const choices = rank(mix, 2);
  assert.deepEqual(keys(choices), [0, 1]);
  assert.equal(choices[1]!.gain, 1);
}

function star(runtime: string, n: number) {
  const rooms = list(n + 2).map((i) => ({
    min: [i * 2, -1, -1],
    max: [i * 2 + 1, 1, 1],
    openness: 0.5,
    adjacent: i === 0 ? list(n).map((j) => j + 1) : i <= n ? [0] : [],
  }));
  const emitters = [0, 1, ...list(n).map(() => n + 1)].map((enclosure) => ({
    ...source,
    shape: 'box',
    enclosure,
    ...box(0),
  }));
  const mix = load(runtime, emitters, [layer], rooms);
  for (const room of [0, 1, n + 1, 0]) {
    const prior = mix.counts.boundary;
    const actual = rank(mix, 12, vector(room * 2, 0, 0));
    assert.equal(mix.counts.boundary - prior, 3);
    const expected = emitters
      .map(({ enclosure }, key) => {
        const occ = crossEnclosureOcclusion(room, enclosure, rooms);
        assert.ok(Math.abs(mix.occlusion(room, enclosure).gain! - occ.gain) < 1e-12);
        const priority = ambienceVoicePriority({
          effectiveGain: occ.gain,
          distanceM: 0,
          outerRadiusM: 500,
          sameEnclosure: room === enclosure,
          weatherCoupled: false,
          isBed: false,
        });
        return { key, priority };
      })
      .filter((c) => c.priority > 0)
      .sort((a, b) => b.priority - a.priority || a.key - b.key);
    assert.deepEqual(keys(actual), keys(expected.slice(0, 12)));
  }
  assert.equal(mix.counts.loaded, 2 * n);
  assert.ok(mix.counts.links > 0 && mix.counts.links <= 36);
}

function dense(runtime: string, limit: number, equal: boolean) {
  let prior = 0;
  for (const n of [512, 1024]) {
    const emitters = list(n).map((i) => ({ ...point, gainScale: equal ? 1 : ((i % 13) + 1) / 13 }));
    const mix = load(runtime, emitters);
    const expected = list(n).sort(
      (a, b) => emitters[b]!.gainScale - emitters[a]!.gainScale || a - b,
    );
    assert.deepEqual(keys(rank(mix, limit)), expected.slice(0, limit));
    assert.equal(mix.counts.peak, limit);
    assert.ok(mix.counts.before >= n - limit);
    if (prior) assert.ok(mix.counts.before <= prior * 2.25);
    prior = mix.counts.before;
  }
}

function projections(runtime: string) {
  const points: AmbienceVec3[] = list(10001).map((i) => [i, 0, 0]);
  for (const n of [1, 12]) {
    const mix = load(
      runtime,
      [{ ...source, shape: 'polyline', points, enclosure: -1 }],
      list(n).map(() => layer),
    );
    for (const x of [-1, 10001, 4100.25]) {
      const p = vector(x, 1, 0);
      const before = mix.counts.project;
      const voices = rank(mix, 12, p);
      assert.equal(voices.length, n);
      for (const choice of voices) {
        const pos = mix.position(choice.entry, vector(x, 1, 0));
        assert.deepEqual([pos.x, pos.y, pos.z], projectPointToPolyline([x, 1, 0], points).closest);
      }
      assert.equal(mix.counts.project - before, 1);
    }
    assert.ok(mix.counts._segment <= 96);
  }
  const math = godotAmbience(runtime);
  const folded: AmbienceVec3[] = [
    [1, 0, 0],
    [1, 0, 0],
    [1, 2, 0],
    ...list(30).map((): AmbienceVec3 => [-1, 2, 0]),
    [-1, 0, 0],
  ];
  const tree = math.segments(folded);
  for (const p of [
    [0, 0, 0],
    [0, 1, 0],
    [-2, 0, 0],
    [1, 2, 0],
  ] as const)
    assert.deepEqual(math.project(p, folded, tree), projectPointToPolyline(p, folded));
}

export function verifyAmbienceMix(runtime: string) {
  expansion(runtime);
  bedCuts(runtime);
  projections(runtime);
  for (const n of [128, 256]) {
    separated(runtime, n);
    star(runtime, n);
  }
  for (const { ambientVoicesMax } of Object.values(LOOK_QUALITY_TIERS)) {
    dense(runtime, ambientVoicesMax, true);
    dense(runtime, ambientVoicesMax, false);
  }
}
