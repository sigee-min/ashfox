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
import {
  evaluateModelHitZones,
  type CompiledHitZone,
  type ModelHitZone,
  type VisiblePartBox,
} from '../../src/model/hitzone';
import type { Vec3 } from '../../src/model/identity';
import { IDENTITY_TRANSFORM, type SceneNode } from '../../src/model/scene';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import {
  emitModelVariants,
  planModelVariants,
  type VariantPlan,
} from '../../src/project/program/asset/variants';
import { SourceFailureError } from '../../src/project/source/failure';
import { DEFAULT_WORKSPACE_LIMITS as limits } from '../../src/project/workspace/limits';
import { eyeFace, eyePalette, eyeStamp } from '../support/eyes';
import { registerTest } from '../support/pending';
import { compileDemoModel } from './asset/fixture';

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

// 1. Direct/descendant encounter order, O(N) proxy read count, and 128-ancestor fallback limit.
{
  const nodes: Record<string, SceneNode> = {};
  const hitzones: CompiledHitZone[] = [],
    partBoxes: VisiblePartBox[] = [],
    expected: ModelHitZone[] = [];
  for (let i = 0; i < 64; i += 1) {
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
    const box = hitzone(`box${i}`, direct.id, 'box'),
      capsule = hitzone(`capsule${i}`, root.id, 'capsule'),
      sphere = hitzone(`sphere${i}`, direct.id, 'sphere');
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
  const tracked = new Proxy(nodes, {
    get(t, k, r) {
      nodeReads += 1;
      return Reflect.get(t, k, r);
    },
  });
  assert.deepEqual(evaluateModelHitZones(hitzones, tracked, partBoxes, 0.5), expected);
  assert.equal(nodeReads, partBoxes.length * 3 + hitzones.length);
  assert.deepEqual(evaluateModelHitZones(hitzones, nodes, [...partBoxes].reverse(), 0.5), expected);
}
for (const locatorCount of [126, 127, 128]) {
  const root = sceneNode('root', 'bone', null),
    direct = sceneNode('direct', 'bone', root.id);
  const nodes: Record<string, SceneNode> = { root, direct };
  let parent = direct;
  for (let i = 0; i < locatorCount; i += 1)
    parent = nodes[`locator${i}`] = sceneNode(`locator${i}`, 'locator', parent.id);
  const part: VisiblePartBox = {
    node: sceneNode('part', 'locator', parent.id),
    box: { min: [1, 2, 3], max: [3, 4, 5] },
  };
  assert.deepEqual(
    evaluateModelHitZones(
      [hitzone('direct', direct.id, 'box'), hitzone('fallback', root.id, 'box')],
      nodes,
      [part],
      1,
    ).map((z) => [z.min, z.max]),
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

const HITZONE_MODEL = `ashfox 1
model main {
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } joint torso { parent = root; role=chest; channels = rotation; } joint head { parent = torso; role = head; channels = rotation; } joint core { parent = torso; role=chest; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } bind torso { parent_origin = (0u, 12u, 0u); } bind head { parent_origin = (0u, 12u, 0u); } bind core { parent_origin = (0u, 6u, -3u); } }
  resource Skin : surface_contract { chart chest { layout = box; coverage = opaque; } chart head { layout = box; coverage = opaque; } chart core { layout = box; coverage = opaque; } material = opaque; }
  surface coat: Skin { material = opaque; texture tex { background = bg; background_alpha = 255; palette { ${eyePalette} bg = #333333; stone = (#666666, #888888, #aaaaaa); } chart chest { layout = box; fill = stone; } ${eyeStamp} chart head { layout = box; fill = stone; ${eyeFace(2, 3)} } chart core { layout = box; fill = stone; } } }
  component Body { requires rig skeleton: R; requires surface skin: Skin; bind bone root to skeleton.root; bind bone torso to skeleton.torso; bind bone head to skeleton.head; bind bone core to skeleton.core; geometry { bone root { bone torso { cube chest { at = (-4u, 12u, -3u); size = (8u, 12u, 6u); surface = skin.chest; } bone head { cube skull { at = (-4u, 24u, -4u); size = (8u, 8u, 8u); surface = skin.head; } } bone core { cube crystal { at = (-2u, 17u, -5u); size = (4u, 4u, 4u); surface = skin.core; } } } } } }
  settings { density = 16; forward = north; profile = creature; } skeleton = S; use body : Body { skeleton = R; skin = coat; }
  hitzone head { bone = head; shape = box; multiplier = 2.0; tag = "headshot"; }
  hitzone torso { bone = torso; shape = capsule; multiplier = 1.0; tag = body; }
  hitzone weakpoint { bone = core; shape = sphere; multiplier = 2.5; tag = critical; }
}`;

// 2. Joint roles & invalid hitzone cases.
for (const role of ['root', 'hips', 'prop'] as const) {
  const r = compileDemoModel(HITZONE_MODEL.replace('role = root;', `role = ${role};`));
  assert.ok(
    r.ok &&
      r.products[0]?.kind === 'model' &&
      r.products[0].telemetry?.boneRoles?.find((b) => b.semanticJoint === 'root')?.role === role,
  );
}
for (const role of ['"root"', 'RoOt', 'leg']) {
  const r = compileDemoModel(HITZONE_MODEL.replace('role = root;', `role = ${role};`));
  assert.ok(
    !r.ok &&
      r.diagnostics.some(
        (d) =>
          d.code === 'asset.invalid-property' && d.message.includes('joint "role": Expected enum'),
      ),
  );
}
for (const src of [
  HITZONE_MODEL.replace('bone = head;', 'bone = nonexistent;'),
  HITZONE_MODEL.replace('shape = sphere;', 'shape = pyramid;'),
  HITZONE_MODEL.replace('multiplier = 2.5;', 'multiplier = 0;'),
]) {
  assert.equal(compileDemoModel(src).ok, false);
}

// 3. SDK hitzone definitions + variant damage_state elaboration & workspace budgets.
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

  const variantSrc = HITZONE_MODEL.replace(
    'size = (8u, 12u, 6u);',
    'size = (8u, chest_h, 6u);',
  ).replace(
    /\}$/,
    '\n  variant intact { state = intact; chest_h = 12u; }\n  variant damaged { state = damaged; break_vfx = "vfx.splinter"; break_sound = "sfx.crack"; chest_h = 8u; }\n  variant destroyed { state = destroyed; break_vfx = "vfx.dust"; break_sound = "sfx.collapse"; chest_h = 4u; }\n}',
  );
  const elaborated = elaborateModelVariants(variantSrc, 'assets/models/main.ashfox');
  assert.deepEqual(
    [
      elaborated.length,
      elaborated[1]!.damageState?.state,
      elaborated[1]!.damageState?.breakVfx,
      elaborated[1]!.damageState?.breakSound,
      elaborated[1]!.source.includes('damage_state'),
    ],
    [3, 'damaged', 'vfx.splinter', 'sfx.crack', false],
  );

  const grouped = variantSrc
    .replace('state = damaged;', 'state = (damaged);')
    .replace('"vfx.splinter"', '("vfx.splinter")');
  assert.deepEqual(elaborateModelVariants(grouped), elaborated);
  for (const mark of ['{', '}', ';', '(']) {
    const r = elaborateModelVariants(
      grouped.replace('state = intact;', `state = intact; break_sound = "${mark}";`),
    );
    assert.deepEqual(
      r.map((v) => v.variantId),
      ['intact', 'damaged', 'destroyed'],
    );
    assert.equal(r[0]?.damageState?.breakSound, mark);
    assert.deepEqual(r.slice(1), elaborated.slice(1));
  }
  const invalid = grouped.replace('(damaged)', 'broken');
  const [err] = parseAssetSource(invalid, 'main.ashfox').diagnostics;
  assert.ok(
    err?.code === 'asset.invalid-damage-state' &&
      err.span.start.offset === invalid.indexOf('broken'),
  );

  const p = 'assets/models/main.ashfox';
  const matrix = (n: number) =>
    HITZONE_MODEL.replace(
      /\}$/,
      `${Array.from({ length: n }, (_, i) => `variant v${i} { state = intact; }`).join('\n')}}`,
    );
  assert.equal(elaborateModelVariants(matrix(limits.maxEntries), p).length, limits.maxEntries);
  const separate = matrix(limits.maxEntries + 1);
  assert.equal(elaborateModelVariants(separate, p).length, limits.maxEntries + 1);
  const overflow = compileDemoModel(separate);
  assert.ok(!overflow.ok && overflow.diagnostics[0]?.code === 'workspace.budget.entries');

  const plan = planModelVariants(variantSrc, p)!;
  let attempts = 0,
    acceptedBytes = 0;
  const tracked: VariantPlan = {
    count: plan.count,
    emit(charge) {
      attempts++;
      return plan.emit((t) => {
        charge(t);
        acceptedBytes += Buffer.byteLength(t);
      });
    },
  };
  const plans = new Map([
    [p, tracked],
    ['other.ashfox', tracked],
  ]);
  const rej = (kind: string) => (e: unknown) =>
    e instanceof SourceFailureError && e.diagnostics[0]?.code === `workspace.budget.${kind}`;
  const modules = Array.from({ length: limits.maxFiles - plan.count * 2 }, (_, i) => ({
    path: `m${i}.ashfox`,
    source: '',
  }));
  assert.throws(
    () => emitModelVariants(plans, modules, limits.maxEntries - plan.count * 2 + 1),
    rej('entries'),
  );
  assert.throws(
    () => emitModelVariants(plans, [...modules, { path: 'extra.ashfox', source: '' }], 0),
    rej('files'),
  );
  assert.equal(attempts, 0);
  const generated = elaborated.map((v) => v.source).join('');
  for (const multibyte of [false, true]) {
    const rem = multibyte
      ? limits.maxSourceBytes - 2 * Buffer.byteLength(generated)
      : limits.maxSourceCodeUnits - 2 * generated.length;
    modules[0]!.source = multibyte
      ? 'é'.repeat(Math.floor(rem / 2)) + 'a'.repeat(rem % 2)
      : 'a'.repeat(rem);
    attempts = acceptedBytes = 0;
    assert.equal(emitModelVariants(plans, modules, limits.maxEntries - plan.count * 2).size, 2);
    assert.deepEqual([attempts, acceptedBytes], [2, 2 * Buffer.byteLength(generated)]);
    modules[0]!.source += `${generated}a`;
    attempts = acceptedBytes = 0;
    assert.throws(
      () => emitModelVariants(plans, modules, 0),
      rej(multibyte ? 'source_bytes' : 'source_code_units'),
    );
    assert.ok(attempts === 1 && acceptedBytes < Buffer.byteLength(generated));
  }

  const compiledVars = compileDemoModel(variantSrc);
  assert.ok(compiledVars.ok);
  const damaged = compiledVars.products.find(
    (pr) => pr.kind === 'model' && pr.entry.entryName === 'main_damaged',
  );
  assert.ok(damaged?.kind === 'model');
  assert.deepEqual(
    [
      damaged.hooks?.damageState?.state,
      damaged.hooks?.damageState?.baseId,
      damaged.hooks?.damageState?.breakVfx,
      damaged.hooks?.damageState?.breakSound,
    ],
    ['damaged', 'main', 'vfx.splinter', 'sfx.crack'],
  );
}

// 4. Bone-bound multi-collider hitzones + glTF emission.
registerTest(
  (async () => {
    const res = compileDemoModel(HITZONE_MODEL);
    assert.ok(res.ok && res.products[0]!.kind === 'model');
    const prod = res.products[0]!;
    const col = computeModelColliders(prod.model);
    assert.equal(col.hitzones?.length, 3);
    const hzHead = col.hitzones!.find((h) => h.id === 'head')!,
      hzTorso = col.hitzones!.find((h) => h.id === 'torso')!,
      hzWeak = col.hitzones!.find((h) => h.id === 'weakpoint')!;
    assert.deepEqual(
      [hzHead.shape, hzHead.multiplier, hzHead.tag, hzHead.center, hzHead.localCenter, hzHead.size],
      ['box', 2, 'headshot', [0, 1.75, 0], [0, 0.25, 0], [0.5, 0.5, 0.5]],
    );
    assert.deepEqual(
      [hzTorso.shape, hzTorso.multiplier, hzTorso.center],
      ['capsule', 1, [0, 1.125, 0]],
    );
    assert.deepEqual(
      [hzWeak.shape, hzWeak.multiplier, hzWeak.tag, hzWeak.radius],
      ['sphere', 2.5, 'critical', 0.125],
    );
    assert.deepEqual(prod.hooks?.colliders?.hitzones, col.hitzones);

    const opened = openAssetProject({
      workspace: prod.workspace,
      entry: prod.entry,
      identity: { id: 'test', revision: '1', createdAt: '2000-01-01T00:00:00.000Z' },
    });
    assert.ok(opened.ok);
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
            ? { bytes: encodeCanonicalPng(rasterizeTexture(doc, tex)), contentType: 'image/png' }
            : null;
        },
      },
    );
    const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
    assert.ok(glbFile?.kind === 'binary');
    const gltfJson = parseGlbContainer<{
      nodes: Array<{ name?: string }>;
      extras?: { ashfox?: { hooks?: { colliders?: { hitzones?: unknown[] } } } };
    }>(glbFile.data)!.gltf;
    assert.ok(
      gltfJson.nodes.some((n) => n.name === 'hitzone_head') &&
        gltfJson.nodes.some((n) => n.name === 'hitzone_weakpoint'),
    );
    assert.equal(gltfJson.extras?.ashfox?.hooks?.colliders?.hitzones?.length, 3);
    console.log('hitzone and damage state tests ok');
  })(),
);
