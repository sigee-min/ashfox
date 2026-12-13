import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { evaluateAssetQuality } from '../../src/audit/model/evaluate';
import { pointDistanceToObb } from '../../src/audit/model/exprAudit';
import type { UvRect } from '../../src/model/identity';
import type { SceneNode } from '../../src/model/scene';
import * as oklch from '../../src/textures/oklch';
import assert from 'node:assert/strict';
import type { CompiledModel } from '../../src/model/compiled';
import type { AuditSceneGeometry } from '../../src/audit/model/geometry';
import { createEyeFindings, eyeFailure } from '../../src/audit/model/eyeEvidence';
import { createPaintIndex, indexEyeMasks } from '../../src/audit/model/eyeMasks';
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
  const chart = indexEyeMasks(sample, createPaintIndex()).chartFor(plane)!;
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
    assert.equal(
      visits,
      (issues ? 7 : 2) * n,
      'coverage and lazy RGB histogram visit only the crop',
    );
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
  const forward = ([x, y, z]: readonly [number, number, number]) => [x, y, z - 1] as const;
  const cube = {
    ...solid,
    center: forward(solid.center),
    aabbMin: forward(solid.aabbMin),
    aabbMax: forward(solid.aabbMax),
    corners: solid.corners.map(forward),
  };
  const first = { ...cube, nodeId: 'first' };
  const second = { ...cube, parentId: 'head0', nodeId: 'second' };
  const extras = Array.from({ length: 32 }, (_, i) => {
    const dx = 100 * (i - 16.5);
    const shift = ([x, y, z]: readonly [number, number, number]) => [x + dx, y, z] as const;
    return {
      ...cube,
      nodeId: 'remote' + i,
      center: shift(cube.center),
      corners: cube.corners.map(shift),
      aabbMin: shift(cube.aabbMin),
      aabbMax: shift(cube.aabbMax),
    };
  });
  const test = { ...geometry, obbs: [first, ...extras, second, slot] };
  const findings = createEyeFindings(sample, test);
  assert.equal(findings.occlusion()[0]?.occluderId, 'first');
  assert.deepEqual(findings.owners.solids('head0'), [first, ...extras, second]);
  const query = findings.owners.spatial('head0');
  assert.equal(query.nearest(first.center, pointDistanceToObb)?.solid, first);
  assert.equal(query.support(first.center, pointDistanceToObb), first);
  const exhaustive = createEyeFindings(sample, { ...geometry, obbs: [first, second, slot] });
  assert.deepEqual(findings.occlusion(), exhaustive.occlusion());
  assert.deepEqual(findings.overhang(), exhaustive.overhang());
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
  checkFinalPaint(model);
  checkProfiles(model, scene);
  const a = sharedOwner(model, 32),
    b = sharedOwner(model, 64);
  for (const key of ['masks', 'corners', 'distances'] as const)
    assert.ok(a[key] > 0 && b[key] < 3 * a[key], JSON.stringify({ a, b }));
  for (const varied of [true, false]) {
    const once = sharedChart(model, scene, 1, 32, varied);
    assert.deepEqual(sharedChart(model, scene, 64, 32, varied), once);
    assert.ok(sharedChart(model, scene, 128, 64, varied).reads < 3 * once.reads);
  }
};

const parts = (model: CompiledModel) => {
  const list = Object.values(model.scene.nodes);
  const slot = list.find((n) => n.kind === 'plane' && n.visible);
  const cube = list.find((n) => n.kind === 'cube');
  assert.ok(slot?.kind === 'plane' && cube?.kind === 'cube');
  const tex = model.textures[slot.faces.front.textureId!]!;
  return { slot, cube, tex };
};

const painted = (
  model: CompiledModel,
  layers: string[],
  uv: UvRect,
  colors: string[] = [],
  background = '#000000',
) => {
  const { slot, cube, tex } = parts(model);
  const front = { ...slot.faces.front, uv };
  const faces = { north: front, south: front, east: front, west: front, up: front, down: front };
  const plane = { ...slot, faces: { ...slot.faces, front } };
  const nodes = {
    ...model.scene.nodes,
    [cube.id]: { ...cube, faces },
    [slot.id]: plane,
    card: { ...plane, id: 'card', tags: [] },
  };
  const rect = { x: 0, y: 0, width: 2, height: 1 };
  const alphaMasks = layers.map((bits, i) => ({ ...rect, id: 'mask' + i, bits }));
  const canvasDetails = colors.map((color, i) => ({ ...rect, id: 'fill' + i, color, alpha: 255 }));
  const texture = {
    ...tex,
    width: 2,
    height: 1,
    raster: { background, backgroundAlpha: 255, alphaMasks, canvasDetails },
  };
  const sample = { ...model, scene: { ...model.scene, nodes }, textures: { [tex.id]: texture } };
  const scene = analyzeSceneGeometry(sample.scene, sample.textures);
  const findings = createEyeFindings(sample, scene);
  return { sample, scene, findings, texture };
};
const checkFinalPaint = (model: CompiledModel) => {
  const full: UvRect = [2, 1, 0, 0];
  for (const layers of [
    ['01', '11'],
    ['11', '01'],
  ]) {
    const flat = [layers[1]!];
    for (const uv of [full, [0, 0, 1, 1], [2, 1, 1, 0]] as const) {
      const { scene, texture, sample, findings } = painted(model, layers, uv);
      const reference = painted(model, flat, uv);
      const bytes = raster.rasterizeTextureSpec(2, 1, texture.raster).rgba;
      const opaque = Math.min(uv[0], uv[2]) === 1 || bytes.at(3) === 255;
      const cube = scene.obbs.find((o) => !o.isPlane)!;
      assert.equal(cube.opaque, opaque);
      assert.equal(!!cube.solidOccluder, opaque);
      assert.equal(scene.obbs.find((o) => o.nodeId === 'card')!.solidPlane, opaque);
      assert.deepEqual(findings.occlusion(), reference.findings.occlusion());
      assert.deepEqual(findings.size(), reference.findings.size());
      assert.deepEqual(
        evaluateAssetQuality({ model: sample }).pillars[0],
        evaluateAssetQuality({ model: reference.sample }).pillars[0],
      );
    }
  }
  const color = (colors: string[], background?: string) => {
    const { sample, scene } = painted(model, ['10'], full, colors, background);
    // Only the expression uses this atlas in the color control.
    return createEyeFindings(sample, {
      ...scene,
      obbs: scene.obbs.filter((o) => o.isExpression),
    }).color();
  };
  const black = '#000000',
    green = '#00ff00';
  assert.deepEqual(color([green, black]), color([black]));
  assert.equal(color([black]).length, 0);
  assert.equal(color([black, green]).length, 1);
  assert.deepEqual(color([], green), color([green]));
};

const sharedOwner = (model: CompiledModel, n: number) => {
  const { slot, cube, tex } = parts(model);
  let masks = 0,
    corners = 0,
    distances = 0;
  const nodes: Record<string, SceneNode> = {};
  for (const bone of Object.values(model.scene.nodes))
    if (bone.kind === 'bone') nodes[bone.id] = bone;
  const alphaMasks = Array.from({ length: n }, (_, i) => ({
    id: 'mask' + i,
    get x() {
      masks++;
      return 4 * i;
    },
    y: 0,
    width: 3,
    height: 1,
    bits: '010',
  }));
  const texture = {
    ...tex,
    width: n * 4,
    height: 1,
    raster: { background: '#000000', backgroundAlpha: 255, alphaMasks, canvasDetails: [] },
  };
  const textures = { [tex.id]: texture };
  for (let i = 0; i < n; i++) {
    const front = { ...slot.faces.front, uv: [4 * i, 0, 4 * i + 2, 1] as const };
    const id = 'slot' + i;
    nodes[id] = {
      ...slot,
      id,
      faces: { ...slot.faces, front },
      transform: { ...slot.transform, position: [20 * i, 0, 0] },
    };
  }
  const scene = { ...model.scene, nodes };
  assert.equal(analyzeSceneGeometry(scene, textures).obbs.length, n);
  assert.equal(masks, 0);
  for (let i = 0; i < n; i++) {
    const front = { ...slot.faces.front, uv: [4 * i + 1, 0, 4 * i + 2, 1] as const };
    const card = 'card' + i;
    nodes[card] = { ...slot, id: card, tags: [], faces: { ...slot.faces, front } };
    const face = { ...front, uv: [4 * i + 3, 0, 4 * i + 4, 1] as const };
    const id = 'cube' + i;
    nodes[id] = {
      ...cube,
      id,
      faces: { north: face, south: face, east: face, west: face, up: face, down: face },
      transform: { ...cube.transform, position: [20 * i, 0, 100] },
    };
  }
  const geometry = analyzeSceneGeometry(scene, textures);
  const probes = masks;
  const obbs = geometry.obbs.map((o) =>
    o.isPlane
      ? o
      : {
          ...o,
          get corners() {
            corners++;
            return o.corners;
          },
          get center() {
            distances++;
            return o.center;
          },
        },
  );
  assert.ok(obbs.every((o) => o.isExpression || o.solidPlane || o.opaque));
  const findings = createEyeFindings({ ...model, scene, textures }, { ...geometry, obbs });
  assert.equal(findings.overhang().length, n);
  assert.equal(findings.occlusion().length, 0);
  findings.size();
  const counts = { masks: probes, corners, distances };
  const owners = findings.owners;
  for (const expr of owners.expressions()) {
    const index = owners.spatial(expr.parentId);
    const solids = owners.solids(expr.parentId);
    const point = expr.center;
    const expected = solids.reduce((best, o) =>
      pointDistanceToObb(point, o) < pointDistanceToObb(point, best) ? o : best,
    );
    assert.equal(index.nearest(point, pointDistanceToObb)?.solid, expected);
  }
  return counts;
};

const sharedChart = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  n: number,
  width: number,
  varied: boolean,
) => {
  const { sample, geometry, texture } = fixture(model, scene, n, '10');
  let reads = 0,
    conversions = 0;
  const canvasDetails = Array.from({ length: width }, (_, x) => ({
    id: 'run' + x,
    x,
    y: 0,
    width: 1,
    height: 1,
    alpha: 255,
    get color() {
      reads++;
      return x === width - 1 ? '#ff0000' : '#00ff00';
    },
  }));
  const alphaMasks = [
    { id: 'mask', x: 0, y: 0, width, height: 1, bits: '1'.repeat(width - 1) + '0' },
  ];
  const atlas = { ...texture, width, raster: { ...texture.raster, canvasDetails, alphaMasks } };
  const nodes = { ...sample.scene.nodes };
  for (const o of geometry.obbs) {
    if (!o.isExpression) continue;
    const plane = nodes[o.nodeId]!;
    assert.ok(plane.kind === 'plane');
    nodes[o.nodeId] = {
      ...plane,
      faces: { ...plane.faces, front: { ...plane.faces.front, uv: [width, 1, 0, 0] } },
    };
  }
  const obbs = geometry.obbs.map((o) => (varied ? o : { ...o, parentId: 'head0' }));
  const findings = createEyeFindings(
    { ...sample, scene: { ...sample.scene, nodes }, textures: { [texture.id]: atlas } },
    { ...geometry, obbs },
  );
  const original = oklch.hexToOklch;
  try {
    Object.assign(oklch, {
      hexToOklch(color: string) {
        conversions++;
        return original(color);
      },
    });
    const results = findings.color();
    assert.equal(results.length, n);
    assert.equal(results[0]!.nodeId, 'slot0');
    assert.equal(results[0]!.glowingRatio, 1);
    assert.equal(conversions, 1);
    return { reads, conversions };
  } finally {
    Object.assign(oklch, { hexToOklch: original });
  }
};

const checkProfiles = (model: CompiledModel, scene: AuditSceneGeometry) => {
  const { sample, geometry, texture } = fixture(model, scene, 3, '10');
  const { cube } = parts(model);
  const nodes = { ...sample.scene.nodes };
  const uv = [0, 0, 2, 1] as const;
  for (const box of geometry.obbs) {
    if (box.isExpression) {
      const node = nodes[box.nodeId]!;
      assert.ok(node.kind === 'plane');
      nodes[box.nodeId] = { ...node, faces: { ...node.faces, front: { ...node.faces.front, uv } } };
    } else {
      const x = box.nodeId === 'cube1' ? 2 : 3;
      const north = { ...cube.faces.north, textureId: texture.id, uv: [x, 0, x + 1, 1] as const };
      nodes[box.nodeId] = { ...cube, id: box.nodeId, faces: { ...cube.faces, north } };
    }
  }
  const canvasDetails = ['#00ff00', '#000000', '#00ff00', '#000000'].map((color, x) => ({
    x,
    y: 0,
    width: 1,
    height: 1,
    color,
    id: String(x),
    alpha: 255,
  }));
  const alphaMasks = [{ id: 'mask', x: 0, y: 0, width: 2, height: 1, bits: '10' }];
  const atlas = { ...texture, raster: { ...texture.raster, alphaMasks, canvasDetails } };
  const findings = createEyeFindings(
    { ...sample, scene: { ...sample.scene, nodes }, textures: { [texture.id]: atlas } },
    geometry,
  );
  assert.deepEqual(
    findings.color().map((hit) => hit.nodeId),
    ['slot0', 'slot2'],
  );
};
