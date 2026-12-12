import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  compileDirectoryWorkspace,
  compileModelToPropBundle,
  evaluateAssetQuality,
  type ModelPropBundle,
} from '../../src';
import { resolveUrbanNightLightProfile } from '../../src/compiler/world/fixtureLights';
import {
  WORLD_PROP_CATALOG,
  type WorldPropAsset,
} from '../../src/compiler/world/village/propCatalog';
import { assertValidPropGeometry, compileShowcaseModelProducts } from '../support/propbundle';
import { loadSlicedShowcaseWorkspace, loadStdLibsCached } from '../support/showcasecache';

/** Phase 3 core fixtures and modern urban streetscape props authored on std/model/prop/*. */
const LIT = [
  'village_hearth',
  'village_lantern',
  'modern_streetlight',
  'modern_bollard',
  'traffic_signal',
  'bus_shelter',
  'vending_machine',
  'neon_sign_vertical',
  'neon_sign_horizontal',
  'parked_sedan',
  'parked_van',
  'alley_pipes',
] as const satisfies readonly WorldPropAsset[];
const UNLIT = [
  'village_well',
  'village_fountain',
  'village_bench',
  'modern_bench',
  'modern_planter',
  'urban_trash_bin',
  'cafe_table_set',
  'utility_pole',
  'utility_wire',
  'shop_awning',
  'ac_outdoor_unit',
  'alley_dumpster',
  'delivery_scooter',
] as const satisfies readonly WorldPropAsset[];
const PROPS: readonly WorldPropAsset[] = [...LIT, ...UNLIT];
const LIT_SET = new Set<WorldPropAsset>(LIT);

/** Hero fixtures and vehicles get the larger flattened-vertex budget; other props stay concise. */
const HERO_PROPS = new Set<WorldPropAsset>([
  'bus_shelter',
  'parked_sedan',
  'parked_van',
  'village_fountain',
]);
const STANDARD_VERTEX_BUDGET = 400;
const HERO_VERTEX_BUDGET = 600;

/** Real-world heights matching the night point-light mount of each lamp fixture. */
const EXACT_HEIGHT_M: Partial<Record<WorldPropAsset, number>> = {
  village_lantern: 3.6,
  modern_streetlight: 5.16,
};
const EPS = 1e-3;

const vertexCount = (bundle: ModelPropBundle): number =>
  (bundle.solid.positions.length + (bundle.emissive?.positions.length ?? 0)) / 3;

/** Height ceiling from the scatter catalog: mount envelope for hung props, else the solid height. */
const heightCeilingM = (name: WorldPropAsset): number | undefined => {
  const spec: { readonly solidM?: number; readonly mountHeightM?: readonly [number, number] } =
    WORLD_PROP_CATALOG[name];
  if (spec.mountHeightM) return spec.mountHeightM[1] - spec.mountHeightM[0];
  return spec.solidM;
};

const assertCatalogFit = (name: WorldPropAsset, bundle: ModelPropBundle): void => {
  const [minX, minY, minZ] = bundle.bounds.min;
  const [maxX, , maxZ] = bundle.bounds.max;
  const [, sy] = bundle.bounds.size;
  const [halfAcross, halfDeep] = WORLD_PROP_CATALOG[name].half;
  assert.equal(minY, 0, `${name}: expected grounded minY === 0`);
  assert.ok(
    minX >= -halfAcross - EPS && maxX <= halfAcross + EPS,
    `${name}: X [${minX}, ${maxX}]m exceeds [-${halfAcross}, +${halfAcross}]m`,
  );
  assert.ok(
    minZ >= -halfDeep - EPS && maxZ <= halfDeep + EPS,
    `${name}: Z [${minZ}, ${maxZ}]m exceeds [-${halfDeep}, +${halfDeep}]m`,
  );
  const exact = EXACT_HEIGHT_M[name];
  if (exact !== undefined) {
    assert.ok(Math.abs(sy - exact) < EPS, `${name}: height ${sy}m != ${exact}m`);
  }
  const ceiling = heightCeilingM(name);
  if (ceiling !== undefined) {
    assert.ok(sy <= ceiling + EPS, `${name}: height ${sy}m exceeds ${ceiling}m`);
  }
};

const emissiveBounds = (
  geom: ModelPropBundle['solid'],
): {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
} => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < geom.positions.length; i += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      const v = geom.positions[i + axis]!;
      min[axis] = Math.min(min[axis]!, v);
      max[axis] = Math.max(max[axis]!, v);
    }
  }
  return { min, max };
};

const assertLampAnchorFit = (name: WorldPropAsset, bundle: ModelPropBundle): void => {
  if (name !== 'village_lantern' && name !== 'modern_streetlight') return;
  const profile = resolveUrbanNightLightProfile(
    name,
    WORLD_PROP_CATALOG[name].kind,
    [0, 0, 0],
    name,
  );
  assert.ok(profile, `${name}: expected night light profile`);
  assert.ok(bundle.emissive, `${name}: expected emissive geometry`);
  const { min, max } = emissiveBounds(bundle.emissive);
  const anchorZ = -profile.reachM;
  assert.ok(min[0] <= EPS && max[0] >= -EPS, `${name}: emissive X [${min[0]}, ${max[0]}] misses 0`);
  assert.ok(
    min[2] <= anchorZ + EPS && max[2] >= anchorZ - EPS,
    `${name}: emissive Z [${min[2]}, ${max[2]}] misses anchor ${anchorZ}m`,
  );
  if (name === 'village_lantern') {
    assert.ok(
      min[1] <= profile.yOffset + EPS && max[1] >= profile.yOffset - EPS,
      `${name}: emissive Y [${min[1]}, ${max[1]}] misses yOffset ${profile.yOffset}m`,
    );
  } else {
    assert.ok(
      min[1] >= profile.yOffset - EPS && min[1] <= profile.yOffset + 0.1,
      `${name}: lens minY ${min[1]}m must sit just above yOffset ${profile.yOffset}m`,
    );
  }
};

const geometryDigest = (bundle: ModelPropBundle): string => {
  const hash = crypto.createHash('sha256');
  for (const geom of [bundle.solid, bundle.emissive]) {
    if (!geom) continue;
    hash.update(Float64Array.from(geom.positions));
    hash.update(Float64Array.from(geom.normals));
    hash.update(Float64Array.from(geom.uvs));
    hash.update(Float64Array.from(geom.colors.values));
    hash.update(Uint32Array.from(geom.indices));
  }
  hash.update(JSON.stringify(bundle.bounds));
  return hash.digest('hex');
};

// 1. Every prop compiles, passes its asset quality gate, fits its catalog envelope and draw budget,
//    and splits lit fixtures into a non-empty emissive bundle.
const productsA = compileShowcaseModelProducts(PROPS);
const digestsA = new Map<WorldPropAsset, string>();
for (const name of PROPS) {
  const product = productsA.get(name)!;
  const audit = evaluateAssetQuality({ model: product.model, telemetry: product.telemetry });
  assert.equal(
    audit.passed,
    true,
    `${name}: audit ${audit.score}/${audit.threshold} ${JSON.stringify(audit.hardGates.filter((g) => !g.passed))}`,
  );
  const bundle = compileModelToPropBundle(product.model);
  assertValidPropGeometry(`${name}.solid`, bundle.solid);
  assertCatalogFit(name, bundle);
  assertLampAnchorFit(name, bundle);
  const budget = HERO_PROPS.has(name) ? HERO_VERTEX_BUDGET : STANDARD_VERTEX_BUDGET;
  assert.ok(vertexCount(bundle) <= budget, `${name}: ${vertexCount(bundle)} verts > ${budget}`);
  if (LIT_SET.has(name)) {
    assert.ok(bundle.emissive, `${name}: lit fixture needs emissive geometry`);
    assertValidPropGeometry(`${name}.emissive`, bundle.emissive);
  } else {
    assert.equal(bundle.emissive, undefined, `${name}: unlit prop must stay solid-only`);
  }
  digestsA.set(name, geometryDigest(bundle));
}

// 2. Determinism: an independent compile flattens to byte-identical geometry for every prop.
const productsB = compileShowcaseModelProducts(PROPS);
for (const name of PROPS) {
  const modelA = productsA.get(name)!.model;
  const modelB = productsB.get(name)!.model;
  assert.notEqual(modelA, modelB, `${name}: expected independent CompiledModel instances`);
  const digestB = geometryDigest(compileModelToPropBundle(modelB));
  assert.equal(digestB, digestsA.get(name), `${name}: flattened geometry is not deterministic`);
}

// 3. Failure path: the emissive split follows the authored render mode, so a lit fixture whose
//    lens skin loses `render_mode = emissive` flattens to solid-only geometry.
const { cfg, files } = loadSlicedShowcaseWorkspace({ models: ['traffic_signal'] });
const signalPath = 'assets/models/props/traffic_signal.ashfox';
const unlitFiles = files.map((file) => {
  if (file.path !== signalPath) return file;
  assert.ok(file.source.includes('render_mode = emissive;'), 'traffic_signal must author emissive');
  return { ...file, source: file.source.replace('render_mode = emissive;', '') };
});
assert.ok(
  unlitFiles.some((file) => file.path === signalPath),
  `${signalPath} must be in the slice`,
);
const unlit = compileDirectoryWorkspace(cfg, unlitFiles, loadStdLibsCached());
assert.equal(unlit.ok, true, `Unlit signal compile failed: ${JSON.stringify(unlit)}`);
const unlitSignal = unlit.ok ? unlit.products.find((p) => p.kind === 'model') : undefined;
assert.ok(unlitSignal && unlitSignal.kind === 'model', 'Missing unlit traffic_signal product');
assert.equal(compileModelToPropBundle(unlitSignal.model).emissive, undefined);

console.log(
  `streetprops: ${PROPS.length} props (${LIT.length} lit) compiled, audited, within budgets, deterministic`,
);
