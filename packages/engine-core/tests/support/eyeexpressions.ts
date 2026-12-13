import assert from 'node:assert/strict';
import type { CompiledModel } from '../../src/model/compiled';
import type { AuditSceneGeometry } from '../../src/audit/model/geometry';
import { createEyeFindings, eyeFailure } from '../../src/audit/model/eyeEvidence';
import { indexEyeMasks } from '../../src/audit/model/eyeMasks';
import * as raster from '../../src/textures/textureRecipe/raster';

const fixture = (model: CompiledModel, scene: AuditSceneGeometry, n: number, bits: string) => {
  const slot = scene.obbs.find((o) => o.isExpression)!;
  const solid = scene.obbs.find((o) => !o.isPlane)!;
  const binding = scene.enabledFaces.find(
    (b) => b.nodeId === slot.nodeId && b.direction === 'front',
  )!;
  const plane = model.scene.nodes[slot.nodeId]!;
  assert.ok(plane.kind === 'plane');
  const id = plane.faces.front.textureId!;
  const nodes = { ...model.scene.nodes };
  const heads = Array.from({ length: n }, (_, i) => 'head' + i);
  const parents = new Map<string, string | null>();
  let reads = 0,
    probes = 0;
  const obbs = heads.flatMap((head, i) => {
    const child = 'child' + i;
    parents.set(head, null);
    parents.set(child, head);
    const nodeId = 'slot' + i;
    const front = { ...plane.faces.front, uv: [4 * i + 3, 1, 4 * i + 1, 0] as const };
    nodes[nodeId] = { ...plane, id: nodeId, faces: { ...plane.faces, front } };
    const cube = {
      ...solid,
      opaque: true,
      eyeSurface: undefined,
      nodeId: 'cube' + i,
      get parentId() {
        reads++;
        return child;
      },
    };
    const expression = {
      ...slot,
      nodeId,
      half: [0.5, 0.5, 0] as const,
      get parentId() {
        reads++;
        return head;
      },
    };
    return [cube, expression];
  });
  const enabledFaces = heads.map((_, i) => {
    const node = nodes['slot' + i]!;
    assert.ok(node.kind === 'plane');
    return { ...binding, nodeId: node.id, face: node.faces.front };
  });
  const alphaMasks = heads.flatMap((head, i) => [
    {
      id: head,
      get x() {
        probes++;
        return 4 * i;
      },
      y: 0,
      width: 4,
      height: 1,
      bits: '1111',
    },
    { id: head + 'last', x: 4 * i + 1, y: 0, width: 2, height: 1, bits },
  ]);
  const canvasDetails = heads.map((head, i) => ({
    id: head,
    x: 4 * i,
    y: 0,
    width: 4,
    height: 1,
    color: '#00ff00',
    alpha: 255,
  }));
  const tex = model.textures[id]!;
  const texture = {
    ...tex,
    width: n * 4,
    height: 1,
    raster: { ...tex.raster!, alphaMasks, canvasDetails },
  };
  const sample = {
    ...model,
    scene: { ...model.scene, nodes },
    textures: { [id]: texture },
    faceRig: { heads, eyes: [], winged: false },
  };
  const geometry = { ...scene, obbs, enabledFaces, boneParents: parents };
  return { sample, geometry, texture, counts: () => ({ reads, probes }) };
};

const exercise = (model: CompiledModel, scene: AuditSceneGeometry, n: number, bits: string) => {
  const { sample, geometry, texture, counts } = fixture(model, scene, n, bits);
  const findings = createEyeFindings(sample, geometry);
  const expected = raster.rasterizeTextureSpec(texture.width, 1, texture.raster);
  const ones = [1, 2].filter((x) => expected.rgba.at(x * 4 + 3) === 255).length;
  const plane = sample.scene.nodes.slot0!;
  assert.ok(plane.kind === 'plane');
  const chart = indexEyeMasks(sample).chartFor(plane)!;
  assert.equal(chart.ones, ones);
  assert.equal(chart.total, 2);
  const issues = ones === 1 ? n : 0;
  const original = raster.rasterizeTextureSpec;
  let visits = 0;
  try {
    Object.assign(raster, {
      rasterizeTextureSpec(...args: Parameters<typeof original>) {
        const result = original(...args);
        return {
          ...result,
          rgba: {
            at(i: number) {
              visits++;
              return result.rgba.at(i);
            },
          },
        };
      },
    });
    const sizes = findings.size();
    assert.equal(sizes.length, issues);
    if (issues) assert.equal(sizes[0]!.eyeAreaU2, 0.5);
    assert.equal(findings.color().length, issues);
    assert.equal(visits, 2 * n, 'both audits reuse the same clipped chart and detail coverage');
  } finally {
    Object.assign(raster, { rasterizeTextureSpec: original });
  }
  assert.equal(findings.overhang().length, 0);
  assert.equal(findings.occlusion().length, 0);
  assert.ok(eyeFailure(sample, { profile: 'creature', findings, scene: geometry }));
  return counts();
};

const tied = (model: CompiledModel, scene: AuditSceneGeometry) => {
  const { sample, geometry } = fixture(model, scene, 1, '01');
  const [solid, slot] = geometry.obbs;
  assert.ok(solid && slot);
  const cube = { ...solid, corners: solid.corners.map(([x, y, z]) => [x, y, z - 1] as const) };
  const first = { ...cube, nodeId: 'first' };
  const second = { ...cube, parentId: 'head0', nodeId: 'second' };
  const test = { ...geometry, obbs: [first, second, slot] };
  const findings = createEyeFindings(sample, test);
  assert.equal(findings.occlusion()[0]?.occluderId, 'first');
  assert.deepEqual(findings.owners.solids('head0'), [first, second]);
  for (const heads of [
    ['head0', 'child0'],
    ['child0', 'head0'],
  ]) {
    const owners = createEyeFindings(
      { ...sample, faceRig: { ...sample.faceRig, heads } },
      test,
    ).owners;
    assert.equal(owners.head('child0'), heads[0]);
  }
};

export const checkExpressions = (model: CompiledModel, scene: AuditSceneGeometry) => {
  for (const bits of ['00', '11', '10']) exercise(model, scene, 2, bits);
  const small = exercise(model, scene, 32, '01');
  const large = exercise(model, scene, 64, '01');
  assert.ok(small.reads > 0 && large.reads < 3 * small.reads, JSON.stringify({ small, large }));
  assert.ok(small.probes > 0 && large.probes < 3 * small.probes, JSON.stringify({ small, large }));
  tied(model, scene);
};
