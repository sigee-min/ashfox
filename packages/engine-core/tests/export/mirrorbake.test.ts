const fixtureDensity = 16;
import assert from 'node:assert/strict';
import {
  compileProjectBundleResolved,
  effectivelyVisibleSceneNodeIds,
  openAssetProject,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import {
  boneTransformMatchesCanonicalFrame,
  type BoneNode,
  type CubeNode,
  type ProjectDocument,
} from '../../src/model';
import { adaptProjectForExport, canonicalProjectFromExportAdapter } from '../../src/export/adapter';
import { bakeMirroredBoneFrames } from '../../src/export/adapter/mirrorBake';
import { validateMinecraftActorProfile } from '../../src/export/targetCheck/actor';
import { validateExportTarget } from '../../src/export/pipeline/validate';

import { buildGltf } from '../../src/export/targets/gltf/gltfDocument';
import { buildModelLod2Mesh } from '../../src/export/targets/gltf/lod/modelLod';
import { computeModelBoundsAndPartSizes } from '../../src/export/targets/gltf/lod/modelLodShell';
import { gltfWorldFaces, gltfWorldVertices, minecraftWorldFaces } from '../support/bakeoracle';

// Fixture: a left-handed rig mounts its root and hand through determinant -1
// frames; the root carries a rotated cube (world det -1) and the hand socket
// mounts a component whose rotated cube sits under two reflections.
const F = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';
const M = 'frame { x_axis = (-1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';
const wsConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'mirror_demo',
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
const source = `ashfox 1
model main {
  resource R : rig_contract {
    handedness = left;
    ${M}
    socket mount: Grip { joint = hand; capacity = one; }
    joint root { parent = none; role = root; ${M} channels = rotation; mirror = none; }
    joint hand { parent = root; role=prop;attachment=held; ${M} channels = rotation; mirror = none; }
  }
  resource Grip : socket_contract {}
  skeleton S : R {
    bind root { parent_origin = (0u, 10u, 0u); ${M} }
    bind hand { parent_origin = (4u, 2u, -1u); ${M} }
  }
  resource Skin : surface_contract { chart base { layout = box; coverage = opaque; } chart part { layout = box; coverage = opaque; } material = opaque; }
  surface coat: Skin {
    material = opaque;
    texture tex { background = bg; background_alpha = 255; palette { bg = #202020; metal = (#505860, #78828c, #a0aab4); } chart base { layout = box; fill = metal; } chart part { layout = box; fill = metal; } }
  }
  component Host {
    requires rig skeleton: R;
    requires surface skin: Skin;
    provides socket mount: Grip capacity = one;
    bind bone root to skeleton.root;
    bind bone hand to skeleton.hand;
    bind socket mount to bone hand { frame { at = (2u, -3u, 4u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
    geometry { bone root { cube base { at = (-2u, 10u, -2u); size = (4u, 4u, 4u); pivot = (-2u, 10u, -2u); rotate = (0deg, 22.5deg, 0deg); surface = skin.base; } bone hand {} } }
  }
  component Prop {
    requires socket grip: Grip;
    requires surface skin: Skin;
    bind socket grip to bone root { frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
    geometry { bone root {
      cube c_rot { at = (1u, 4u, -1u); size = (3u, 2u, 2u); pivot = (1u, 4u, -1u); rotate = (0deg, 22.5deg, 0deg); surface = skin.part; }
    } }
  }
  settings { density = ${fixtureDensity}; forward = north; profile = prop; }
  skeleton = S;
  use host : Host { skeleton = R; skin = coat; }
  use prop : Prop { skin = coat; }
  connect host.mount -> prop.grip;
}`;

const compiled = compileDirectoryWorkspace(wsConfig, [
  { path: 'assets/models/main.ashfox', source },
]);
assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
if (!compiled.ok) throw new Error('fixture failed');
const prod = compiled.products[0]!;
if (prod.kind !== 'model') throw new Error('fixture must be a model');
const opened = openAssetProject({
  workspace: prod.workspace,
  entry: prod.entry,
  identity: { id: 'main', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
});
assert.equal(opened.ok, true);
if (!opened.ok) throw new Error('fixture failed to open');
const project = opened.project;
const doc = project.document;
assert.deepEqual(doc.scene.nodes['root']!.transform.scale, [-1, 1, 1]);
assert.deepEqual(doc.scene.nodes['hand']!.transform.scale, [-1, 1, 1]);

const roundFaceDecimals = (fKey: string | { readonly key: string }): string =>
  (typeof fKey === 'string' ? fKey : fKey.key).replace(/-?\d+\.\d+/g, (m) => Number(m).toFixed(2));

/** LOD0 oracle: the emitted quantized glTF read back through node TRS. */
const emittedGltf = (document: ProjectDocument) => {
  const target = { target: 'glb', modelPath: 'main' } as const;
  const validated = validateExportTarget(adaptProjectForExport(document, target), {
    profileId: 'gltf.2',
    errorMessage: 'glTF fixture failed validation.',
  });
  return buildGltf(validated.document);
};
const lod0 = emittedGltf(doc);
const lod0Json = lod0.document as unknown as Parameters<typeof gltfWorldFaces>[0];
const texture = [
  doc.settings.textureResolution.width,
  doc.settings.textureResolution.height,
] as const;

// #R2-1: LOD2 and bounds share the LOD0 transform, normal and winding authority.
const expected = gltfWorldVertices(lod0Json, lod0.binary, 1 / fixtureDensity);
const lod2 = buildModelLod2Mesh(doc);
assert.equal(lod2.partCount, 2);
const lod2Vecs = Array.from({ length: lod2.positions.length / 3 }, (_, i) => [
  ...lod2.positions.slice(i * 3, i * 3 + 3).map((v) => v * fixtureDensity),
  ...lod2.normals.slice(i * 3, i * 3 + 3),
]);
const expVecs = expected.map((v) => [...v.position, ...v.normal]);
for (const lv of lod2Vecs) {
  assert.ok(
    expVecs.some(
      (ev) =>
        ev.slice(0, 3).every((x, k) => Math.abs(x - lv[k]!) < 1e-3) &&
        ev.slice(3, 6).every((x, k) => Math.abs(x - lv[k + 3]!) < 1.5e-2),
    ),
    `LOD2 vertex/normal ${lv.map((x) => x.toFixed(3)).join(',')} missing from emitted LOD0`,
  );
}
for (let i = 0; i < lod2.indices.length; i += 3) {
  const [a, b, c] = [0, 1, 2].map((k) => lod2.indices[i + k]! * 3);
  const p = (o: number, k: number) => lod2.positions[o + k]!;
  const e1 = [0, 1, 2].map((k) => p(b!, k) - p(a!, k));
  const e2 = [0, 1, 2].map((k) => p(c!, k) - p(a!, k));
  const cross = [
    e1[1]! * e2[2]! - e1[2]! * e2[1]!,
    e1[2]! * e2[0]! - e1[0]! * e2[2]!,
    e1[0]! * e2[1]! - e1[1]! * e2[0]!,
  ];
  const dot = cross.reduce((sum, v, k) => sum + v * lod2.normals[a! + k]!, 0);
  assert.ok(dot > 0, `LOD2 triangle ${i / 3} winding must agree with its normal`);
}
const analysis = computeModelBoundsAndPartSizes(doc);
const bounds = analysis.bounds;
// Accessors are INT16 quantized, so compare within quantization step precision.
for (let axis = 0; axis < 3; axis += 1) {
  const values = expected.map((v) => v.position[axis]! / fixtureDensity);
  assert.ok(Math.abs(bounds.min[axis]! - Math.min(...values)) < 1e-3, `bounds.min[${axis}]`);
  assert.ok(Math.abs(bounds.max[axis]! - Math.max(...values)) < 1e-3, `bounds.max[${axis}]`);
}
// Part volumes carry no rotation noise, so the selectCubes tie-break is stable.
assert.equal(analysis.parts.get('host/root/base')!.volume, 64);
assert.equal(analysis.parts.get('prop/root/c_rot')!.volume, 12);

// #R2-4: Minecraft actor targets fold the mirror frames into geometry.
const bedrock = { target: 'bedrock', namespace: 'demo', modelPath: 'main' } as const;
for (const target of ['bedrock', 'geckolib5'] as const) {
  const view = adaptProjectForExport(doc, { ...bedrock, target });
  validateExportTarget(view, { profileId: view.formatProfile.id, errorMessage: target });
}
const adapted = adaptProjectForExport(doc, bedrock);
assert.deepEqual(adapted.deliveryAdaptation?.mirroredBoneIds, ['root', 'hand']);
for (const id of ['root', 'hand']) {
  const bone = adapted.scene.nodes[id] as BoneNode;
  assert.deepEqual(bone.transform.scale, [1, 1, 1]);
  // The folded bone's sealed frame agrees with its identity scale.
  assert.equal(bone.canonicalFrame?.determinant, 1, id);
  assert.equal(boneTransformMatchesCanonicalFrame(bone), true, id);
}
const canonicalFaces = gltfWorldFaces(lod0Json, lod0.binary, texture, 1 / fixtureDensity);
assert.equal(canonicalFaces.length, 12);
const restored = canonicalProjectFromExportAdapter(adapted);
const frames = (document: ProjectDocument) =>
  Object.values(document.scene.nodes).map((n) => [
    n.id,
    n.transform,
    n.kind === 'bone' ? n.canonicalFrame : null,
    n.kind === 'cube' ? [n.boxUv, n.uvOffset ?? null, n.mirror, n.faces] : null,
  ]);
assert.deepEqual(frames(restored), frames(doc));
// The fold bakes box UV into per-face rects; the record restores the authored mode.
const boxCubes = ['host/root/base', 'prop/root/c_rot'];
for (const id of boxCubes) {
  assert.equal((doc.scene.nodes[id] as CubeNode).boxUv, true, `${id} fixture uses box UV`);
  assert.equal((restored.scene.nodes[id] as CubeNode).boxUv, true, `${id} keeps box UV`);
}
assert.deepEqual(Object.keys(adapted.deliveryAdaptation?.mirroredCubes ?? {}).sort(), boxCubes);
assert.throws(
  () =>
    canonicalProjectFromExportAdapter({
      ...adapted,
      deliveryAdaptation: {
        ...adapted.deliveryAdaptation,
        mirroredCubes: { 'host/root/base': { boxUv: 'yes' } } as never,
      },
    }),
  /mirroredCubes/,
);
const pendingBundleChecks = (async () => {
  const resolveBlob = async () => null;
  for (const target of ['bedrock', 'geckolib5'] as const) {
    const files = (
      await compileProjectBundleResolved(project, { ...bedrock, target }, { resolveBlob })
    ).files;
    const geo = files.find((file) => file.path.endsWith('.geo.json'));
    assert.ok(geo && 'text' in geo && typeof geo.text === 'string');
    assert.deepEqual(
      minecraftWorldFaces(JSON.parse(geo.text)['minecraft:geometry'][0].bones).map(
        roundFaceDecimals,
      ),
      canonicalFaces.map(roundFaceDecimals),
      `${target} geometry must keep every world corner, outward normal and texel orientation`,
    );
  }
  const bundle = await compileProjectBundleResolved(project, bedrock, { resolveBlob });
  assert.ok(
    bundle.adaptations.converted.some((entry) => entry.code === 'scene.mirror_baked_for_actor'),
  );
})();
const mirrorBucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(mirrorBucket)) mirrorBucket.push(pendingBundleChecks);

// Animation channels below a baked mirror are conjugated with the geometry.
const withClip: ProjectDocument = {
  ...doc,
  animations: {
    swing: {
      id: 'swing',
      name: 'swing',
      durationSeconds: 1,
      fps: 20,
      loop: 'loop',
      triggers: {},
      channels: {
        rot: {
          id: 'rot',
          targetNodeId: 'prop/root',
          property: 'rotation',
          keys: [
            {
              id: 'k0',
              timeSeconds: 0,
              value: [10, 20, { kind: 'molang', source: 'q.x' }],
              interpolation: 'linear',
            },
          ],
        },
        pos: {
          id: 'pos',
          targetNodeId: 'prop/root',
          property: 'position',
          keys: [{ id: 'k1', timeSeconds: 0, value: [1, 2, 3], interpolation: 'linear' }],
        },
        own: {
          id: 'own',
          targetNodeId: 'root',
          property: 'rotation',
          keys: [{ id: 'k2', timeSeconds: 0, value: [10, 20, 30], interpolation: 'linear' }],
        },
      },
    },
  } as unknown as ProjectDocument['animations'],
};
const baked = bakeMirroredBoneFrames(withClip).document.animations['swing']!.channels;
// Two nested reflections (root, hand) cancel on prop/root; root keeps its own keys.
assert.deepEqual(baked['rot']!.keys[0]!.value, [10, 20, { kind: 'molang', source: 'q.x' }]);
assert.deepEqual(baked['pos']!.keys[0]!.value, [1, 2, 3]);
assert.deepEqual(baked['own']!.keys[0]!.value, [10, 20, 30]);
const single = bakeMirroredBoneFrames({
  ...withClip,
  scene: {
    ...withClip.scene,
    nodes: {
      ...withClip.scene.nodes,
      hand: {
        ...(withClip.scene.nodes['hand'] as BoneNode),
        transform: { ...withClip.scene.nodes['hand']!.transform, scale: [1, 1, 1] },
      },
    },
  },
}).document.animations['swing']!.channels;
assert.deepEqual(single['rot']!.keys[0]!.value, [10, -20, { kind: 'molang', source: '-(q.x)' }]);
assert.deepEqual(single['pos']!.keys[0]!.value, [-1, 2, 3]);

// Unbakeable subtrees stay mirrored so the target check rejects them explicitly.
const cube = doc.scene.nodes['host/root/base'] as CubeNode;
const blocked = bakeMirroredBoneFrames({
  ...doc,
  scene: {
    ...doc.scene,
    nodes: { ...doc.scene.nodes, 'host/root/base': { ...cube, kind: 'taper' } as never },
  },
});
assert.deepEqual(blocked.bakedBoneIds, ['hand']);

// Undoing the fold restores the original animations, not just the transforms.
const adaptedClip = adaptProjectForExport(withClip, bedrock);
assert.deepEqual(canonicalProjectFromExportAdapter(adaptedClip).animations, withClip.animations);
const sumClip = bakeMirroredBoneFrames({
  ...withClip,
  animations: {
    swing: {
      ...withClip.animations['swing']!,
      channels: {
        own: {
          ...withClip.animations['swing']!.channels['own']!,
          targetNodeId: 'hand',
          keys: [
            {
              id: 'k3',
              timeSeconds: 0,
              value: [0, { kind: 'molang', source: '-(q.a)+(q.b)' }, 0],
              interpolation: 'linear',
            },
          ],
        },
      },
    },
  } as unknown as ProjectDocument['animations'],
}).document.animations['swing']!.channels;
assert.deepEqual(sumClip['own']!.keys[0]!.value[1], {
  kind: 'molang',
  source: '-(-(q.a)+(q.b))',
});

// A corrupted fold record fails closed instead of passing as canonical.
assert.throws(
  () =>
    canonicalProjectFromExportAdapter({
      ...adapted,
      deliveryAdaptation: { mirroredBoneIds: 'root' as never },
    }),
  /mirroredBoneIds/,
);
assert.throws(
  () =>
    canonicalProjectFromExportAdapter({
      ...adapted,
      deliveryAdaptation: { mirroredBoneIds: ['host/root/base'] },
    }),
  /not a folded bone/,
);

// The left-handed diagnostic names the mirror only for a pure mirror frame.
const blockedRoot = {
  ...blocked.document,
  formatProfile: adapted.formatProfile,
  textures: adapted.textures,
};
const unbaked = (document: typeof blockedRoot) => {
  const messages: string[] = [];
  validateMinecraftActorProfile(document, effectivelyVisibleSceneNodeIds(document), (finding) => {
    if (finding.code === 'format.unbaked_transform') messages.push(finding.message);
  });
  return messages;
};
assert.match(unbaked(blockedRoot).join('\n'), /left-handed \(mirrored\) bone frame/);
const shifted = {
  ...blockedRoot,
  scene: {
    ...blockedRoot.scene,
    nodes: {
      ...blockedRoot.scene.nodes,
      root: {
        ...blockedRoot.scene.nodes['root']!,
        transform: { ...blockedRoot.scene.nodes['root']!.transform, position: [1, 0, 0] },
      },
    },
  },
} as typeof blockedRoot;
const shiftedMessages = unbaked(shifted).join('\n');
assert.match(shiftedMessages, /position and scale must be baked/);
assert.doesNotMatch(shiftedMessages, /left-handed/);
console.log('mirror bake tests ok');
