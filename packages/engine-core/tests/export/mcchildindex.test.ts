import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { adaptProjectForExport } from '../../src/export/adapter';
import { createCompactJsonExportFile } from '../../src/export/json';
import { compileMinecraftAnimationChannel } from '../../src/export/minecraft/channel';
import { buildMinecraftGeometry } from '../../src/export/minecraft/geometry';
import { optimizeMinecraftAnimationChannel } from '../../src/export/minecraft/optimize';
import { computeMinecraftVisibleBounds } from '../../src/export/minecraft/visibleBounds';
import { exportMinecraftBedrock } from '../../src/export/targets/bedrock/exporter';
import { exportGeckoLib5 } from '../../src/export/targets/geckolib5/exporter';
import type {
  AxisCubeNode,
  PlaneNode,
  ProjectDocument,
  SceneNode,
  TransformChannel,
  TransformKeyframe,
} from '../../src/model';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportProject } from './fixture';

// #421: one visible-child index per export, never one scene scan per bone.
const project = exportProject();
const template = project.document.scene.nodes['body/root/torso'];
assert.ok(template?.kind === 'cube' && template.geometryMode === 'axis-box');
const torso: AxisCubeNode = template;

const base = (id: string, parentId: string | null, visible = true) => ({
  id,
  name: id,
  parentId,
  visible,
  transform: structuredClone(torso.transform),
});
const cube = (id: string, parentId: string | null, x: number, visible = true): SceneNode => ({
  ...structuredClone(torso),
  ...base(id, parentId, visible),
  bounds: { from: [x, 0, 0], to: [x + 4, 4, 4] },
});
const plane = (id: string, parentId: string | null, x: number): PlaneNode => ({
  ...base(id, parentId),
  transform: { ...structuredClone(torso.transform), position: [x, 2, 8] },
  kind: 'plane',
  size: [4, 4],
  basis: { normal: [0, 0, 1], uAxis: [1, 0, 0], vAxis: [0, 1, 0], orientation: 'normal' },
  sidedness: 'front',
  coverageId: id,
  faces: {
    front: structuredClone(torso.faces.south),
    back: { enabled: false, textureId: null },
  },
});

const boneId = (index: number): string => `bone_${String(index).padStart(4, '0')}`;

/** Every fourth bone is childless, every fourth is hidden with visible children. */
const boneNodes = (index: number): SceneNode[] => {
  const id = boneId(index);
  const x = index * 16;
  const bone: SceneNode = { ...base(id, null, index % 4 !== 3), kind: 'bone' };
  if (index % 4 === 2) return [bone];
  return [
    bone,
    cube(`${id}_cube_a`, id, x),
    cube(`${id}_cube_b`, id, x + 8),
    cube(`${id}_cube_hidden`, id, x + 12, false),
    plane(`${id}_plane`, id, x),
    { ...base(`${id}_spot_a`, id), kind: 'locator' },
    { ...base(`${id}_spot_b`, id), kind: 'locator' },
  ];
};

const actorDocument = (boneCount: number): ProjectDocument => {
  const nodes = Array.from({ length: boneCount }, (_, index) => boneNodes(index)).flat();
  nodes.push(cube('loose_a', null, -16), cube('loose_b', null, -32), plane('loose_c', null, -16));
  // Insertion order opposes ID order, so the output order must come from the index.
  nodes.reverse();
  return {
    ...project.document,
    animations: {},
    scene: {
      roots: nodes.filter((node) => node.parentId === null).map((node) => node.id),
      nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    },
  };
};

const OPTIONS = { formatVersion: '1.21.0', identifier: 'geometry.scale' };

/** Build through a node record that counts full enumerations and node reads. */
const countedBuild = (document: ProjectDocument, options = OPTIONS) => {
  let scans = 0;
  let reads = 0;
  const nodes = new Proxy(document.scene.nodes, {
    ownKeys: (target) => {
      scans += 1;
      return Reflect.ownKeys(target);
    },
    get: (target, key, receiver) => {
      reads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  const geometry = buildMinecraftGeometry(
    { ...document, scene: { ...document.scene, nodes } },
    options,
  );
  return { geometry, scans, reads, nodeCount: Object.keys(document.scene.nodes).length };
};

// Grouping, visibility, loose root, and ID order across K >= 2 bones.
const small = countedBuild(actorDocument(8));
const bones = small.geometry['minecraft:geometry'][0]!.bones;
assert.deepEqual(
  bones.map((bone) => bone.name),
  ['ashfox_root', ...[0, 1, 2, 4, 5, 6].map(boneId)],
);
assert.deepEqual(
  bones.map((bone) => bone.cubes?.map((element) => element.origin[0])),
  [
    [12, 28, 16],
    ...[0, 1, 2, 4, 5, 6].map((index) =>
      index % 4 === 2
        ? undefined
        : [-index * 16 - 4, -index * 16 - 12, index === 0 ? 0 : -index * 16],
    ),
  ],
);
assert.deepEqual(
  bones.map((bone) => Object.keys(bone.locators ?? {})),
  [
    [],
    ...[0, 1, 2, 4, 5, 6].map((index) =>
      index % 4 === 2 ? [] : [`${boneId(index)}_spot_a`, `${boneId(index)}_spot_b`],
    ),
  ],
);
const empty = countedBuild(actorDocument(0)).geometry['minecraft:geometry'][0]!.bones;
assert.deepEqual(
  empty.map((bone) => bone.name),
  ['ashfox_root'],
);

// Scale: enumerations stay constant and reads stay linear while bones grow 64x.
const large = countedBuild(actorDocument(512));
assert.equal(large.geometry['minecraft:geometry'][0]!.bones.length, 1 + 384);
assert.equal(large.scans, small.scans, 'scene enumerations must not depend on bone count');
assert.ok(
  large.reads <= large.nodeCount * 8,
  `expected linear node reads, got ${large.reads} for ${large.nodeCount} nodes`,
);

// Both actor exporters emit exactly the bytes of the counted shared build.
const targets = [
  { target: 'bedrock', run: exportMinecraftBedrock },
  { target: 'geckolib5', run: exportGeckoLib5 },
] as const;
for (const { target, run } of targets) {
  const source = actorDocument(64);
  const adapter = { target, namespace: 'demo', modelPath: 'scale' };
  const adapted = adaptProjectForExport(source, adapter);
  const profile = adapted.formatProfile;
  assert.ok(profile.id === 'minecraft.bedrock' || profile.id === 'minecraft.java.geckolib5');
  const file = run(source, adapter, project.build).files.find((entry) => entry.role === 'geometry');
  assert.ok(file?.kind === 'json');
  const counted = countedBuild(adapted, {
    formatVersion: profile.geometryFormatVersion,
    identifier: profile.geometryIdentifier,
  });
  assert.equal(
    file.text,
    createCompactJsonExportFile('geometry', file.path, counted.geometry).text,
    `${target} geometry must come from the shared index`,
  );
  assert.equal(counted.scans, small.scans);
}

// Visible bounds: exact Bedrock/GeckoLib5 geometry hashes, half-ULP radius, and O(N) deep rig.
const testMinecraftVisibleBounds = (): void => {
  const source = VALID_ASSET_SOURCE.replace(
    '      bone root {',
    `      bone root {
        bone arm {
          pivot = (1u, 4u, 0u); rotate = (0deg, 0deg, 25deg);
          cube upper { at = (-2u, 4u, -2u); size = (4u, 4u, 4u); inflate = 0.5u; surface = skin.body; }
          bone wrist {
            pivot = (2u, 8u, 0u); rotate = (0deg, 20deg, 0deg);
            cube palm { at = (0u, 8u, -2u); size = (4u, 4u, 4u); inflate = 1u;
              pivot = (1u, 9u, 0u); rotate = (15deg, 0deg, 0deg); surface = skin.body; }
            cube cuff { at = (-2u, 12u, -2u); size = (4u, 4u, 4u); inflate = -0.5u; surface = skin.body; }
          }
          bone tip {
            cube finger { at = (4u, 6u, -2u); size = (4u, 4u, 4u); surface = skin.body; }
          }
        }`,
  );
  const boundsProj = exportProject(source, 'visible-bounds');
  for (const [target, exportActor, expectedHash] of [
    [
      'bedrock',
      exportMinecraftBedrock,
      'ecc77f76af416fa21f1cccf01b33214ce6f8d88f910618a5148d448d8b1ffa0e',
    ],
    [
      'geckolib5',
      exportGeckoLib5,
      '34e3897fced079093fbb2d532041e3212fcb44fe7d45e52a571ea341c5671041',
    ],
  ] as const) {
    const geometry = exportActor(
      boundsProj.document,
      { target, namespace: 'demo', modelPath: 'bounds' },
      boundsProj.build,
    ).files.find((file) => file.role === 'geometry');
    assert.ok(geometry?.kind === 'json', target);
    assert.equal(createHash('sha256').update(geometry.text).digest('hex'), expectedHash, target);
  }
  const halfUlp = 2 ** -50;
  assert.deepEqual(
    computeMinecraftVisibleBounds([
      {
        name: 'tip',
        parent: 'joint',
        rotation: [0, 1, 0],
        pivot: [2 * halfUlp, 0, 0],
        cubes: [{ origin: [8 + 2 * halfUlp, 0, 0], size: [0, 0, 0] }],
      },
      { name: 'base', rotation: [1, 0, 0] },
      { name: 'joint', parent: 'base', rotation: [0, 0, 1], pivot: [halfUlp, 0, 0] },
    ]),
    { width: 1, height: 2, offset: [0, 0, 0] },
  );
  type BoundsBone = Parameters<typeof computeMinecraftVisibleBounds>[0][number];
  const depth = 4096;
  const deepRig = Array.from({ length: depth }, (_, level): BoundsBone => ({
    name: `bone_${level}`,
    ...(level === 0 ? {} : { parent: `bone_${level - 1}` }),
    pivot: [0, level, 0],
    rotation: [0, 0, 15],
    cubes: [
      { origin: [0, level, 0], size: [1, 1, 1] },
      { origin: [1, level, 0], size: [1, 1, 1] },
    ],
  })).reverse();
  const hypot = Math.hypot;
  let distanceCalls = 0;
  Math.hypot = (...values) => {
    distanceCalls += 1;
    assert.ok(distanceCalls < depth * 18, 'one distance per rotated bone and cube corner');
    return hypot(...values);
  };
  try {
    assert.deepEqual(computeMinecraftVisibleBounds(deepRig), {
      width: 513,
      height: 514,
      offset: [0, 0, 0],
    });
  } finally {
    Math.hypot = hypot;
  }
};

// Minecraft animation optimizer comparison budget, piecewise reduction, off-grid retention, and tolerances.
const testMinecraftAnimBudget = (): void => {
  const channel = (
    property: TransformChannel['property'],
    count: number,
    valueAt: (index: number) => TransformKeyframe['value'],
  ): TransformChannel => ({
    id: 'test-channel' as TransformChannel['id'],
    targetNodeId: 'test-bone' as TransformChannel['targetNodeId'],
    property,
    keys: Array.from({ length: count }, (_, index) => ({
      id: `key-${index}` as TransformKeyframe['id'],
      timeSeconds: index,
      value: valueAt(index),
      interpolation: 'linear',
    })),
  });
  for (const count of [2048, 8192]) {
    const input = channel('position', count, (index) => [index % 2 ? -2 : 2, 3, 4]);
    let timeReads = 0;
    const measured = {
      ...input,
      keys: input.keys.map((key) => ({
        ...key,
        get timeSeconds() {
          timeReads += 1;
          assert.ok(timeReads <= 3 * 16 * count, 'linear key comparison budget exceeded');
          return key.timeSeconds;
        },
      })),
    };
    const optimized = optimizeMinecraftAnimationChannel(measured);
    assert.ok(timeReads > 3 * count);
    assert.equal(optimized.keys.length, count);
    assert.ok(optimized.keys.every((key, index) => key === measured.keys[index]));
    for (const dialect of ['bedrock', 'geckolib5'] as const) {
      const options = { dialect, formatVersion: '1.8.0' } as const;
      const encoded = JSON.stringify(compileMinecraftAnimationChannel(input, options));
      assert.equal(encoded, JSON.stringify(compileMinecraftAnimationChannel(input, options)));
      assert.deepEqual(
        Object.entries(JSON.parse(encoded)),
        input.keys.map((key) => [String(key.timeSeconds), [-(key.value[0] as number), 3, 4]]),
      );
    }
  }
  const ramp = channel('scale', 8193, (index) => [
    1 + index / 4096,
    1 + Math.abs(index - 4096) / 4096,
    2 - index / 8192,
  ]);
  assert.deepEqual(optimizeMinecraftAnimationChannel(ramp).keys, [
    ramp.keys[0],
    ramp.keys[4096],
    ramp.keys[8192],
  ]);
  const alternating = channel('position', 2048, (index) => [index % 2 ? -2 : 2, 3, 4]);
  const offGridTime = 1024.250049;
  const withOffGridKey = {
    ...alternating,
    keys: [
      ...alternating.keys.slice(0, 1025),
      {
        id: 'off-grid' as TransformKeyframe['id'],
        timeSeconds: offGridTime,
        value: [2 - 4 * (offGridTime - 1024), 3, 4] as const,
        interpolation: 'linear' as const,
      },
      ...alternating.keys.slice(1025),
    ],
  };
  for (const dialect of ['bedrock', 'geckolib5'] as const) {
    const encoded = compileMinecraftAnimationChannel(withOffGridKey, {
      dialect,
      formatVersion: '1.8.0',
    });
    assert.ok(!Array.isArray(encoded));
    const decoded: typeof encoded = JSON.parse(JSON.stringify(encoded));
    const samples = Object.entries(decoded)
      .map(([timestamp, value]) => {
        assert.ok(Array.isArray(value) && typeof value[0] === 'number');
        return { time: Number(timestamp), x: value[0] };
      })
      .sort((a, b) => a.time - b.time);
    for (const time of [1024.25, offGridTime, 1024.5, 1024.9999]) {
      const rightIndex = samples.findIndex((s) => s.time >= time);
      const left = samples[rightIndex - 1]!;
      const right = samples[rightIndex]!;
      const actual = left.x + (right.x - left.x) * ((time - left.time) / (right.time - left.time));
      assert.ok(Math.abs(actual - (-2 + 4 * (time - 1024))) <= 0.000001, `${dialect}@${time}`);
    }
    assert.ok(Object.hasOwn(decoded, String(offGridTime)));
  }
  for (const [property, tolerance] of [
    ['position', 0.000001],
    ['scale', 0.000001],
    ['rotation', 0.0005],
  ] as const) {
    for (const magnitude of [tolerance, tolerance * 1.01]) {
      const input = channel(property, 3, (index) => [index, index === 1 ? magnitude : 0, 1]);
      assert.deepEqual(
        optimizeMinecraftAnimationChannel(input).keys,
        magnitude > tolerance ? input.keys : [input.keys[0], input.keys[2]],
      );
    }
  }
};

testMinecraftVisibleBounds();
testMinecraftAnimBudget();
console.log('Minecraft geometry child index, visible bounds and anim budget ok');
