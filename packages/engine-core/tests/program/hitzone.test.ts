import { parseAssetSource } from '../../src/project/program/asset/parse';
import { DEFAULT_WORKSPACE_LIMITS as limits } from '../../src/project/workspace/limits';
import {
  emitModelVariants,
  planModelVariants,
  type VariantPlan,
} from '../../src/project/program/asset/variants';
import { SourceFailureError } from '../../src/project/source/failure';
import { eyePalette, eyeStamp, eyeFace } from '../support/eyes';
import assert from 'node:assert/strict';
import {
  computeModelColliders,
  elaborateModelVariants,
  encodeCanonicalPng,
  exportProductionProjectResolved,
  generateAllRuntimeSdks,
  openAssetProject,
  parseGlbContainer,
  rasterizeTexture,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import {
  evaluateModelHitZones,
  type CompiledHitZone,
  type ModelHitZone,
  type VisiblePartBox,
} from '../../src/model/hitzone';
import type { Vec3 } from '../../src/model/identity';
import { IDENTITY_TRANSFORM, type SceneNode } from '../../src/model/scene';

const sceneNode = (
  id: string,
  kind: 'bone' | 'locator',
  parentId: string | null,
  pivot: Vec3 = [0, 0, 0],
): SceneNode => ({
  id,
  kind,
  name: id,
  parentId,
  visible: true,
  transform: { ...IDENTITY_TRANSFORM, pivot },
});

const hitzone = (id: string, bone: string, shape: CompiledHitZone['shape']): CompiledHitZone => ({
  id,
  bone,
  shape,
  multiplier: 1,
  tag: 'body',
});

// Independent bone hierarchies exercise both direct/descendant encounter orders.
{
  const partitionCount = 64;
  const nodes: Record<string, SceneNode> = {};
  const hitzones: CompiledHitZone[] = [];
  const partBoxes: VisiblePartBox[] = [];
  const expected: ModelHitZone[] = [];
  for (let i = 0; i < partitionCount; i += 1) {
    const x = i * 10;
    const root = (nodes[`root${i}`] = sceneNode(`root${i}`, 'bone', null));
    const direct = (nodes[`direct${i}`] = sceneNode(`direct${i}`, 'bone', root.id, [0, 2, 0]));
    const locator = (nodes[`locator${i}`] = sceneNode(`locator${i}`, 'locator', direct.id));
    const child = (nodes[`child${i}`] = sceneNode(`child${i}`, 'bone', direct.id));
    const near: VisiblePartBox[] = [
      {
        node: sceneNode(`near${i}a`, 'locator', locator.id),
        box: { min: [x, 1, -1], max: [x + 1, 2, 0] },
      },
      {
        node: sceneNode(`near${i}b`, 'locator', locator.id),
        box: { min: [x + 1, 2, 0], max: [x + 2, 3, 1] },
      },
    ];
    const far: VisiblePartBox = {
      node: sceneNode(`far${i}`, 'locator', child.id),
      box: { min: [x + 4, -2, -3], max: [x + 6, 6, 3] },
    };
    partBoxes.push(...(i % 2 === 0 ? [far, ...near] : [...near, far]));
    const box = hitzone(`box${i}`, direct.id, 'box');
    const capsule = hitzone(`capsule${i}`, root.id, 'capsule');
    const sphere = hitzone(`sphere${i}`, direct.id, 'sphere');
    hitzones.push(capsule, box, sphere);
    expected.push(
      { ...capsule, center: [x + 3, 2, 0], localCenter: [x + 3, 2, 0], radius: 3, height: 8 },
      {
        ...box,
        center: [x + 1, 2, 0],
        localCenter: [x + 1, 1, 0],
        min: [x, 1, -1],
        max: [x + 2, 3, 1],
        size: [2, 2, 2],
      },
      { ...sphere, center: [x + 1, 2, 0], localCenter: [x + 1, 1, 0], radius: 1 },
    );
  }
  let nodeReads = 0;
  const trackedNodes = new Proxy(nodes, {
    get(target, key, receiver) {
      nodeReads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  assert.deepEqual(evaluateModelHitZones(hitzones, trackedNodes, partBoxes, 0.5), expected);
  assert.equal(nodeReads, partBoxes.length * 3 + hitzones.length);
  assert.deepEqual(evaluateModelHitZones(hitzones, nodes, [...partBoxes].reverse(), 0.5), expected);
}

// Only descendant fallback stops after 128 ancestors.
for (const locatorCount of [126, 127, 128]) {
  const root = sceneNode('root', 'bone', null);
  const direct = sceneNode('direct', 'bone', root.id);
  const nodes: Record<string, SceneNode> = { root, direct };
  let parent = direct;
  for (let i = 0; i < locatorCount; i += 1) {
    const id = `locator${i}`;
    parent = nodes[id] = sceneNode(id, 'locator', parent.id);
  }
  const part: VisiblePartBox = {
    node: sceneNode('part', 'locator', parent.id),
    box: { min: [1, 2, 3], max: [3, 4, 5] },
  };
  const zones = [hitzone('direct', direct.id, 'box'), hitzone('fallback', root.id, 'box')];
  assert.deepEqual(
    evaluateModelHitZones(zones, nodes, [part], 1).map((zone) => [zone.min, zone.max]),
    [
      [part.box.min, part.box.max],
      locatorCount === 126
        ? [part.box.min, part.box.max]
        : [
            [-0.1, -0.1, -0.1],
            [0.1, 0.1, 0.1],
          ],
    ],
  );
}

const wsConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'hitzone_demo',
  packages: [
    {
      name: 'demo',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'main', path: 'main.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});

const HITZONE_MODEL = `ashfox 1
model main {
  rig contract R {
    joint root { parent = none; role = root; channels = rotation; }
    joint torso { parent = root; role=chest; channels = rotation; }
    joint head { parent = torso; role = head; channels = rotation; }
    joint core { parent = torso; role=chest; channels = rotation; }
  }
  skeleton S implements R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind torso { parent_origin = (0u, 12u, 0u); }
    bind head { parent_origin = (0u, 12u, 0u); }
    bind core { parent_origin = (0u, 6u, -3u); }
  }
  surface contract Skin {
    chart chest box { coverage = opaque; }
    chart head box { coverage = opaque; }
    chart core box { coverage = opaque; }
    material = opaque;
  }
  surface coat: Skin {
    material = opaque;
    texture tex {
      background = bg; background_alpha = 255;
      palette { ${eyePalette} bg = #333333; stone = (#666666, #888888, #aaaaaa); }
      chart chest box { fill = stone; }
      ${eyeStamp} chart head box { fill = stone; ${eyeFace(2, 3)} }
      chart core box { fill = stone; }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone torso to skeleton.torso;
    bind bone head to skeleton.head;
    bind bone core to skeleton.core;
    geometry {
      bone root {
        bone torso {
          cube chest { origin = (-4u, 12u, -3u); size = (8u, 12u, 6u); surface = skin.chest; }
          bone head {
            cube skull { origin = (-4u, 24u, -4u); size = (8u, 8u, 8u); surface = skin.head; }
          }
          bone core {
            cube crystal { origin = (-2u, 17u, -5u); size = (4u, 4u, 4u); surface = skin.core; }
          }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = S;
  use Body as body { skeleton = R; skin = coat; }

  hitzone head { bone = head; shape = box; multiplier = 2.0; tag = "headshot"; }
  hitzone torso { bone = torso; shape = capsule; multiplier = 1.0; tag = body; }
  hitzone weakpoint { bone = core; shape = sphere; multiplier = 2.5; tag = critical; }
}`;

for (const [literal, expected] of [
  ['root', 'root'],
  ['hips', 'hips'],
  ['prop', 'prop'],
] as const) {
  const source = HITZONE_MODEL.replace('role = root;', `role = ${literal};`);
  const result = compileDirectoryWorkspace(wsConfig, [
    { path: 'assets/models/main.ashfox', source },
  ]);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const product = result.products[0];
  assert.ok(product?.kind === 'model');
  const root = product.telemetry?.boneRoles?.find((bone) => bone.semanticJoint === 'root');
  assert.equal(root?.role, expected, literal);
}

for (const role of ['"root"', 'RoOt', 'leg']) {
  const result = compileDirectoryWorkspace(wsConfig, [
    {
      path: 'assets/models/main.ashfox',
      source: HITZONE_MODEL.replace('role = root;', 'role = ' + role + ';'),
    },
  ]);
  assert.ok(!result.ok);
  assert.ok(
    result.diagnostics.some(
      (d) =>
        d.code === 'asset.invalid-property' && d.message.includes('joint "role": Expected enum'),
    ),
  );
}

// 1. Bone-bound multi-collider hitzones + glTF emission.
const runAsync = async (): Promise<void> => {
  const res = compileDirectoryWorkspace(wsConfig, [
    { path: 'assets/models/main.ashfox', source: HITZONE_MODEL },
  ]);
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (!res.ok) return;
  const prod = res.products[0]!;
  assert.equal(prod.kind, 'model');
  if (prod.kind !== 'model') return;

  const col = computeModelColliders(prod.model);
  assert.equal(col.hitzones?.length, 3);
  const hzHead = col.hitzones!.find((h) => h.id === 'head')!;
  const hzTorso = col.hitzones!.find((h) => h.id === 'torso')!;
  const hzWeak = col.hitzones!.find((h) => h.id === 'weakpoint')!;

  assert.equal(hzHead.shape, 'box');
  assert.equal(hzHead.multiplier, 2.0);
  assert.equal(hzHead.tag, 'headshot');
  assert.deepEqual(hzHead.center, [0, 1.75, 0]);
  assert.deepEqual(hzHead.localCenter, [0, 0.25, 0]);
  assert.deepEqual(hzHead.size, [0.5, 0.5, 0.5]);

  assert.equal(hzTorso.shape, 'capsule');
  assert.equal(hzTorso.multiplier, 1.0);
  assert.deepEqual(hzTorso.center, [0, 1.125, 0]);

  assert.equal(hzWeak.shape, 'sphere');
  assert.equal(hzWeak.multiplier, 2.5);
  assert.equal(hzWeak.tag, 'critical');
  assert.equal(hzWeak.radius, 0.125);
  assert.deepEqual(prod.hooks?.colliders?.hitzones, col.hitzones);

  // GLTF export carries hitzone_<id> nodes + extras.ashfox.hooks.colliders.hitzones.
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: 'test', revision: '1', createdAt: '2000-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (opened.ok) {
    const doc = opened.project.document;
    const textures = new Map(Object.values(doc.textures).map((t) => [t.source.key, t]));
    const bundle = await exportProductionProjectResolved(
      opened.project,
      { target: 'glb', modelPath: 'main' },
      {
        hooks: prod.hooks,
        resolveBlob: async (ref) => {
          const tex = textures.get(ref.key);
          return tex
            ? {
                bytes: encodeCanonicalPng(rasterizeTexture(doc, tex)),
                contentType: 'image/png',
              }
            : null;
        },
      },
    );
    const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
    assert.ok(glbFile && glbFile.kind === 'binary');
    const gltfJson = parseGlbContainer<{
      nodes: Array<{ name?: string; extras?: { ashfox?: { hitzone?: { id: string } } } }>;
      extras?: { ashfox?: { hooks?: { colliders?: { hitzones?: unknown[] } } } };
    }>(glbFile.data)!.gltf;
    assert.ok(gltfJson.nodes.some((n) => n.name === 'hitzone_head'));
    assert.ok(gltfJson.nodes.some((n) => n.name === 'hitzone_weakpoint'));
    assert.equal(gltfJson.extras?.ashfox?.hooks?.colliders?.hitzones?.length, 3);
  }
};

// 2. SDKs emit hitzone definitions across TS / C# / GDScript.
{
  const sdks = generateAllRuntimeSdks();
  assert.match(sdks.three[0]!.content, /export interface AshfoxHitZone/);
  assert.match(
    sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content,
    /public sealed class AshfoxHitZoneEntry/,
  );
  assert.match(
    sdks.godot.find((f) => f.fileName === 'ashfox_actor.gd')!.content,
    /func get_hit_zone/,
  );
}

// 3. Variant damage_state elaboration + backward compatibility.
{
  const variantSrc = HITZONE_MODEL.replace(
    'size = (8u, 12u, 6u);',
    'size = (8u, chest_h, 6u);',
  ).replace(
    /\}$/,
    `
  variant intact {
    state = intact;
    chest_h = 12u;
  }
  variant damaged {
    state = damaged;
    break_vfx = "vfx.splinter";
    break_sound = "sfx.crack";
    chest_h = 8u;
  }
  variant destroyed {
    state = destroyed;
    break_vfx = "vfx.dust";
    break_sound = "sfx.collapse";
    chest_h = 4u;
  }
}`,
  );
  const elaborated = elaborateModelVariants(variantSrc, 'assets/models/main.ashfox');
  assert.equal(elaborated.length, 3);
  assert.equal(elaborated[1]!.damageState?.state, 'damaged');
  assert.equal(elaborated[1]!.damageState?.breakVfx, 'vfx.splinter');
  assert.equal(elaborated[1]!.damageState?.breakSound, 'sfx.crack');
  assert.equal(
    elaborated[1]!.source.includes('damage_state'),
    false,
    'variant elaboration must pass damageState in memory without injecting DSL text',
  );

  const grouped = variantSrc
    .replace('state = damaged;', 'state = (damaged);')
    .replace('"vfx.splinter"', '("vfx.splinter")');
  assert.deepEqual(elaborateModelVariants(grouped), elaborated);
  for (const mark of ['{', '}', ';', '(']) {
    const result = elaborateModelVariants(
      grouped.replace('state = intact;', 'state = intact; break_sound = "' + mark + '";'),
    );
    assert.deepEqual(
      result.map((v) => v.variantId),
      ['intact', 'damaged', 'destroyed'],
    );
    assert.equal(result[0]?.damageState?.breakSound, mark);
    assert.deepEqual(result.slice(1), elaborated.slice(1));
  }
  const invalid = grouped.replace('(damaged)', 'broken');
  const [error] = parseAssetSource(invalid, 'main.ashfox').diagnostics;
  assert.equal(error?.code, 'asset.invalid-damage-state');
  assert.equal(error?.span.start.offset, invalid.indexOf('broken'));
  const path = 'assets/models/main.ashfox';
  const matrix = (count: number) =>
    HITZONE_MODEL.replace(
      /\}$/,
      Array.from({ length: count }, (_, i) => `variant v${i} { state = intact; }`).join('\n') + '}',
    );
  assert.equal(elaborateModelVariants(matrix(limits.maxEntries), path).length, limits.maxEntries);
  const separate = matrix(limits.maxEntries + 1);
  assert.equal(elaborateModelVariants(separate, path).length, limits.maxEntries + 1);
  const overflow = compileDirectoryWorkspace(wsConfig, [{ path, source: separate }]);
  assert.ok(!overflow.ok);
  assert.equal(overflow.diagnostics[0]?.code, 'workspace.budget.entries');

  const plan = planModelVariants(variantSrc, path)!;
  let attempts = 0;
  let acceptedBytes = 0;
  const tracked: VariantPlan = {
    count: plan.count,
    emit(charge) {
      attempts++;
      return plan.emit((text) => {
        charge(text);
        acceptedBytes += Buffer.byteLength(text);
      });
    },
  };
  const plans = new Map([
    [path, tracked],
    ['other.ashfox', tracked],
  ]);
  const rejection = (kind: string) => (error: unknown) =>
    error instanceof SourceFailureError &&
    error.diagnostics[0]?.code === 'workspace.budget.' + kind;
  const modules = Array.from({ length: limits.maxFiles - plan.count * 2 }, (_, i) => ({
    path: `m${i}.ashfox`,
    source: '',
  }));
  assert.throws(
    () => emitModelVariants(plans, modules, limits.maxEntries - plan.count * 2 + 1),
    rejection('entries'),
  );
  assert.throws(
    () => emitModelVariants(plans, [...modules, { path: 'extra.ashfox', source: '' }], 0),
    rejection('files'),
  );
  assert.equal(attempts, 0);
  const generated = elaborated.map((v) => v.source).join('');
  for (const multibyte of [false, true]) {
    const remaining = multibyte
      ? limits.maxSourceBytes - 2 * Buffer.byteLength(generated)
      : limits.maxSourceCodeUnits - 2 * generated.length;
    const padding = multibyte
      ? 'é'.repeat(Math.floor(remaining / 2)) + 'a'.repeat(remaining % 2)
      : 'a'.repeat(remaining);
    modules[0]!.source = padding;
    attempts = acceptedBytes = 0;
    const exact = emitModelVariants(plans, modules, limits.maxEntries - plan.count * 2);
    assert.equal(exact.size, 2);
    assert.equal(attempts, 2);
    assert.equal(acceptedBytes, 2 * Buffer.byteLength(generated));
    modules[0]!.source += generated + 'a';
    attempts = acceptedBytes = 0;
    assert.throws(
      () => emitModelVariants(plans, modules, 0),
      rejection(multibyte ? 'source_bytes' : 'source_code_units'),
    );
    assert.equal(attempts, 1);
    assert.ok(acceptedBytes < Buffer.byteLength(generated));
  }

  const compiledVars = compileDirectoryWorkspace(wsConfig, [
    { path: 'assets/models/main.ashfox', source: variantSrc },
  ]);
  assert.equal(
    compiledVars.ok,
    true,
    compiledVars.ok ? '' : JSON.stringify(compiledVars.diagnostics),
  );
  if (compiledVars.ok) {
    const damaged = compiledVars.products.find(
      (p) => p.kind === 'model' && p.entry.entryName === 'main_damaged',
    );
    assert.ok(damaged && damaged.kind === 'model');
    assert.equal(damaged.hooks?.damageState?.state, 'damaged');
    assert.equal(damaged.hooks?.damageState?.baseId, 'main');
    assert.equal(damaged.hooks?.damageState?.breakVfx, 'vfx.splinter');
    assert.equal(damaged.hooks?.damageState?.breakSound, 'sfx.crack');
  }
}

// 4. Negative cases: missing bone, bad shape, negative multiplier.
{
  const badBone = HITZONE_MODEL.replace('bone = head;', 'bone = nonexistent;');
  const r1 = compileDirectoryWorkspace(wsConfig, [
    { path: 'assets/models/main.ashfox', source: badBone },
  ]);
  assert.equal(r1.ok, false);

  const badShape = HITZONE_MODEL.replace('shape = sphere;', 'shape = pyramid;');
  const r2 = compileDirectoryWorkspace(wsConfig, [
    { path: 'assets/models/main.ashfox', source: badShape },
  ]);
  assert.equal(r2.ok, false);

  const badMult = HITZONE_MODEL.replace('multiplier = 2.5;', 'multiplier = 0;');
  const r3 = compileDirectoryWorkspace(wsConfig, [
    { path: 'assets/models/main.ashfox', source: badMult },
  ]);
  assert.equal(r3.ok, false);
}

const p = runAsync().then(() => console.log('hitzone and damage state tests ok'));
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(p);
