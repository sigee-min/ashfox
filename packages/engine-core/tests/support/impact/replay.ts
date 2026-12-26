import assert from 'node:assert/strict';
import * as api from '../../../../library/sdk/spec/impact';
import v from './vectors.json';

const { weapon, surface, instance, seed } = v.source;
const layer: api.ImpactSound = { ...v.policy, category: 'Impact', sound: 'soft' };
const bands = v.bands.map(([speed, sound]) => ({
  speed: Number(speed),
  sounds: sound ? [{ ...layer, sound: String(sound) }] : null,
  effect: null,
  flash: null,
  hitstopTicks: 0,
  shake: null,
}));
type Hit = [number, number, string, number, number, unknown];
export const impactEventFixture = (change: Partial<api.PlayImpact>) =>
  ({ ...v.source, ...change }) as api.PlayImpact;
const resolve = (change: Partial<api.PlayImpact>, missing = '') =>
  api.resolveImpact(
    impactEventFixture(change),
    [{ weapon, surface, bands }],
    (_, id) => id !== missing,
  );
for (const frames of v.frames) {
  const seen = new Set<string>();
  const hits = v.hits.slice() as Hit[];
  for (const now of frames) {
    while (hits.length && hits[0][0] <= now) {
      const [tick, generation, eventId, occurrence, speed, expected] = hits.shift()!;
      const { event, response } = resolve({ tick, generation, eventId, occurrence, speed });
      const status = api.impactDelivery(event, now, seen.has(event.key) ? 'duplicate' : 'ready');
      const gains = response.sounds?.flatMap((s) => [s.sound, s.gain]) ?? null;
      assert.deepEqual(status === 'play' ? gains : status, expected);
      seen.add(event.key);
    }
  }
  assert.equal(hits.length, 0);
}
for (const normal of v.invalid)
  assert.throws(() => resolve({ normal: normal as [number, number, number] }), /normal/);
const [surfaceMiss, soundMiss] = v.missing;
assert.throws(() => resolve({ surface: surfaceMiss }), new RegExp(surfaceMiss));
assert.throws(() => resolve({}, soundMiss), new RegExp(soundMiss));
type Delivery = [number, Parameters<typeof api.impactDelivery>[2], string];
for (const [now, state, result] of v.delivery as Delivery[])
  assert.equal(api.impactDelivery(v.source, now, state), result);
let bag: api.ImpactBag | undefined;
for (const [i, id] of v.draws.entries()) {
  bag = api.impactVariant(v.variants, seed + i, bag);
  assert.equal(bag.last, id);
}
const voice = { id: 'old', emitter: instance, layer, tick: 10, distance: 1 };
assert.equal(api.impactAdmission(voice, [], 9, 2, 2), 'cooldown');
assert.deepEqual(api.impactAdmission({ ...voice, id: 'new' }, [voice], 8, 2, 2), { steal: 'old' });
