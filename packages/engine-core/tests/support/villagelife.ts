import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { measureLotOccupancy } from '../../src/audit/world/villageLife';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { compileShowcaseWorld } from './showworld';

const propCount = (prod: WorldProduct, settlement: string, kind: string): number =>
  prod.settlements.find((s) => s.name === settlement)!.village!.props.filter((p) => p.kind === kind)
    .length;

const YARD_KINDS = [
  'crates',
  'bench',
  'fence',
  'gate',
  'garden',
  'eave_lantern',
  'woodpile',
] as const;

/** A showcase village is densely housed, dressed by kind, and inside the bounds its author drew. */
const assertLivedIn = (prod: WorldProduct, name: string, minBuildings: number): void => {
  const s = prod.settlements.find((x) => x.name === name)!;
  const { lots, filled } = measureLotOccupancy(s);
  assert.ok(filled >= lots * 0.7, `${name} houses ${filled}/${lots} lots`);
  assert.ok(s.placements.length >= minBuildings, `${name} has ${s.placements.length} buildings`);
  for (const kind of YARD_KINDS) {
    assert.ok(propCount(prod, name, kind) > 0, `${name} places ${kind}`);
  }
  const lamps = propCount(prod, name, 'lantern');
  assert.ok(lamps >= 4 && lamps <= 64, `${name} lights its plaza and streets (${lamps})`);
  const centers = ['well', 'fountain', 'hearth'].map((k) => propCount(prod, name, k));
  assert.equal(
    centers.reduce((a, b) => a + b, 0),
    1,
    `${name} has one centerpiece`,
  );
  for (const role of ['inn', 'chapel', 'forge', 'keep'] as const) {
    const twins = s.placements.filter((p) => p.role === role).length;
    assert.ok(twins <= 1, `${name} never clones its ${role}`);
  }
};

/**
 * One showcase world passes every hard gate, each named village is lived in, and its farm
 * plots grow crops. Each world runs as its own test file so no single unit sets the tail.
 */
export const assertShowcaseVillages = (
  id: string,
  villages: Readonly<Record<string, number>>,
): void => {
  const prod = compileShowcaseWorld(id);
  const { hardGates } = evaluateWorldAudit(prod, buildWorldGltfBundle(prod));
  const failed = hardGates.filter((g) => !g.passed);
  assert.deepEqual(failed, [], `${id} passes every hard gate`);
  for (const [name, min] of Object.entries(villages)) assertLivedIn(prod, name, min);
  const crops = prod.settlements.flatMap((s) =>
    (s.village?.props ?? []).filter((p) => p.asset.startsWith('crop_')),
  );
  assert.ok(crops.length > 0, `${id} grows crops on its farm plots`);
};
