import assert from 'node:assert/strict';

import { adaptProjectForExport, type ExportAdaptedDocument } from '../../src/export/adapter';
import { createCompactJsonExportFile } from '../../src/export/json';
import { buildMinecraftGeometry } from '../../src/export/minecraft/geometry';
import { exportMinecraftBedrock } from '../../src/export/targets/bedrock/exporter';
import { exportGeckoLib5 } from '../../src/export/targets/geckolib5/exporter';
import type { AxisCubeNode, PlaneNode, ProjectDocument, SceneNode } from '../../src/model';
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

console.log('Minecraft geometry: one visible child index per export ok');
