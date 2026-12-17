import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { validateProjectDocument } from '../../src';
import { exactCornerDigest } from '../../src/exactGeometry';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { IDENTITY_TRANSFORM, type BoneNode, type CubeNode, type PlaneNode } from '../../src/model';
import { measureSceneGeometry } from '../../src/model/measurement/geometry';
import { inspectNodeSurface } from '../../src/model/measurement/surface';
import { createProjectDocument } from '../../src/project/create';
import type { InvariantFinding } from '../../src/validation/contract';
import { validateOrientedCubeAuthority } from '../../src/validation/scene/orientedCube';
import { disposeGlbTree, parseGlbBytes } from '../../../render-core/src/glbLoad';
import { isThreeMesh, isThreeStandardMaterial } from '../../../render-core/src/threeGuards';
import { exportProject } from '../export/fixture';
import { registerTest } from '../support/pending';

// 1. Rest-pose measurements, parent transforms, signed planes, inflated/oriented cubes, and surface inspection.
{
  const project = exportProject();
  const original = Object.values(project.document.scene.nodes).find((n) => n.kind === 'cube');
  assert.ok(original);
  const cube: CubeNode = {
    ...original,
    id: 'cube',
    parentId: 'bone',
    geometryMode: 'axis-box',
    bounds: { from: [0, 0, 0], to: [2, 4, 6] },
    orientedBox: undefined,
    inflate: 0,
    transform: { ...IDENTITY_TRANSFORM },
  };
  const bone: BoneNode = {
    id: 'bone',
    name: 'bone',
    kind: 'bone',
    parentId: null,
    visible: true,
    transform: { position: [10, 2, 0], pivot: [0, 0, 0], rotation: [0, 0, 90], scale: [2, 1, 1] },
  };
  const doc = { ...project.document, scene: { roots: ['bone'], nodes: { bone, cube } } };
  const req = { nodeId: 'cube', scope: 'node' as const, groundY: 0, tolerance: 1e-8 };
  const res = measureSceneGeometry(doc, req);
  assert.ok(res.ok);
  for (const [actual, expected] of res.value.bounds.min.map((v, i) => [v, [8, -18, 0][i]!])) {
    assert.ok(Math.abs(actual - expected) < 1e-8);
  }
  assert.deepEqual(res.value.dimensions.map(Math.round), [4, 4, 6]);
  assert.equal(res.value.ground.relation, 'penetrating');

  const plain = {
    ...doc,
    scene: { roots: ['cube'], nodes: { cube: { ...cube, parentId: null } } },
  };
  const contact = measureSceneGeometry(plain, req);
  assert.ok(contact.ok && contact.value.ground.relation === 'touching');
  assert.equal(measureSceneGeometry(plain, { ...req, nodeId: 'missing' }).ok, false);
  assert.equal(measureSceneGeometry(plain, { ...req, tolerance: NaN }).ok, false);
  assert.equal(measureSceneGeometry(plain, Object.assign({ ...req }, { extra: true })).ok, false);
  assert.equal(measureSceneGeometry(doc, { ...req, nodeId: 'bone' }).ok, false);
  assert.equal(measureSceneGeometry(doc, { ...req, nodeId: 'bone', scope: 'subtree' }).ok, true);
  assert.equal(
    measureSceneGeometry(
      { ...doc, scene: { ...doc.scene, nodes: { cube, bone: { ...bone, parentId: 'bone' } } } },
      req,
    ).ok,
    false,
  );

  const plane: PlaneNode = {
    id: 'plane',
    name: 'plane',
    kind: 'plane',
    parentId: null,
    visible: false,
    transform: { ...IDENTITY_TRANSFORM },
    size: [2, 3],
    basis: { uAxis: [0, 0, 1], vAxis: [0, 1, 0], normal: [-1, 0, 0], orientation: 'normal' },
    sidedness: 'front',
    coverageId: 'plane-chart',
    faces: { front: original.faces.north, back: original.faces.south },
  };
  const planeRes = measureSceneGeometry(
    { ...plain, scene: { roots: ['plane'], nodes: { plane } } },
    { ...req, nodeId: 'plane' },
  );
  assert.ok(planeRes.ok);
  assert.deepEqual(planeRes.value.dimensions, [0, 3, 2]);
  assert.equal(inspectNodeSurface(plain, 'cube')?.faces.length, 6);
  assert.equal(inspectNodeSurface(doc, 'bone'), null);
  assert.equal(inspectNodeSurface(plain, '__proto__'), null);

  const oriented: CubeNode = {
    ...cube,
    parentId: null,
    geometryMode: 'oriented-box',
    bounds: undefined,
    orientedBox: {
      unrotatedFrom: [0, 0, 0],
      unrotatedTo: [2, 4, 6],
      pivot: [0, 0, 0],
      rotation: { axis: 'z', angle22_5Units: 2 },
      cornerDenominator: 1,
      cornerNumerators: [],
      cornerDigest: '',
      faceChartDigest: '',
      coverProofDigest: '',
    },
  };
  const oriRes = measureSceneGeometry(
    { ...plain, scene: { roots: ['cube'], nodes: { cube: oriented } } },
    req,
  );
  assert.ok(oriRes.ok);
  assert.ok(Math.abs(oriRes.value.bounds.min[0] + 4 / Math.sqrt(2)) < 1e-8);
  assert.ok(Math.abs(oriRes.value.dimensions[0] - 6 / Math.sqrt(2)) < 1e-8);

  const infRes = measureSceneGeometry(
    {
      ...plain,
      scene: {
        roots: ['cube'],
        nodes: {
          cube: {
            ...cube,
            parentId: null,
            inflate: 1,
            transform: { ...IDENTITY_TRANSFORM, scale: [2, 1, 1] },
          },
        },
      },
    },
    req,
  );
  assert.ok(infRes.ok);
  assert.deepEqual(infRes.value.bounds, { min: [-2, -1, -1], max: [6, 5, 7] });
}

// 2. Oriented-cube exact corner authority, pre-encode rejection, and rotation schema bounds.
{
  type OrientedCube = Extract<CubeNode, { geometryMode: 'oriented-box' }>;
  type Corner = OrientedCube['orientedBox']['cornerNumerators'][number];
  const face = { enabled: false, textureId: null };
  const cube: OrientedCube = {
    id: 'cube',
    name: 'Cube',
    kind: 'cube',
    parentId: null,
    transform: IDENTITY_TRANSFORM,
    visible: true,
    inflate: 0,
    mirror: false,
    boxUv: false,
    faces: { north: face, south: face, east: face, west: face, up: face, down: face },
    geometryMode: 'oriented-box',
    orientedBox: {
      unrotatedFrom: [0, 0, 0],
      unrotatedTo: [1, 1, 1],
      pivot: [0, 0, 0],
      rotation: { axis: 'z', angle22_5Units: 2 },
      cornerDenominator: 1,
      cornerNumerators: [],
      cornerDigest: '',
      faceChartDigest: '',
      coverProofDigest: '',
    },
  };
  const nodePath = 'scene.nodes.cube';
  const findingsFor = (cornerNumerators: readonly Corner[], cornerDigest: string) => {
    const findings: InvariantFinding[] = [];
    validateOrientedCubeAuthority(
      { ...cube, orientedBox: { ...cube.orientedBox, cornerNumerators, cornerDigest } },
      nodePath,
      (f) => findings.push(f),
    );
    return findings;
  };
  const assertInvalid = (findings: readonly InvariantFinding[]) =>
    assert.deepEqual(
      findings.map(({ code, severity, path }) => ({ code, severity, path })),
      [
        {
          code: 'cube.invalid_bounds',
          severity: 'error',
          path: `${nodePath}.orientedBox.cornerDigest`,
        },
      ],
    );

  const firstCorner: Corner = ['0'.repeat(58), '0'.repeat(42), '0'.repeat(42)];
  const otherCorners = Array.from({ length: 7 }, (_, i): Corner => [
    String(i + 1).padStart(42, '0'),
    '0'.repeat(42),
    '0'.repeat(42),
  ]);
  const atLimit = [firstCorner, ...otherCorners];
  const digest = exactCornerDigest(cube.orientedBox.cornerDenominator, atLimit);
  assert.deepEqual(findingsFor(atLimit, digest), []);
  assertInvalid(findingsFor(atLimit, ''));

  const project = createProjectDocument({
    id: 'project',
    name: 'Oriented cube',
    revision: 'local-0001',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const smallCorners = Array.from({ length: 8 }, (_, i): Corner => [
    String(i & 1),
    String((i >> 1) & 1),
    String(i >> 2),
  ]);
  const smallDigest = exactCornerDigest(cube.orientedBox.cornerDenominator, smallCorners);
  const docWith = (orientedBoxPatch: Record<string, unknown>) => ({
    ...project,
    scene: {
      roots: [cube.id],
      nodes: {
        [cube.id]: {
          ...cube,
          orientedBox: {
            ...cube.orientedBox,
            cornerNumerators: smallCorners,
            cornerDigest: smallDigest,
            ...orientedBoxPatch,
          },
        },
      },
    },
  });
  assert.equal(validateProjectDocument(docWith({})).valid, true);

  const missingCorner = smallCorners.slice();
  Reflect.deleteProperty(missingCorner, 2);
  const missingCoord = smallCorners.map((c) => [...c]);
  Reflect.deleteProperty(missingCoord[2], 1);

  const origEncode = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = () => {
    throw new Error('Invalid exact corners must be rejected before digest encoding');
  };
  try {
    const [x, y, z] = firstCorner;
    assertInvalid(findingsFor([[`0${x}`, y, z], ...otherCorners], digest));
    assertInvalid(findingsFor([['invalid', y, z], ...otherCorners], digest));
    for (const corners of [missingCorner, missingCoord]) {
      const report = validateProjectDocument(docWith({ cornerNumerators: corners }));
      assert.equal(report.valid, false);
      assertInvalid(report.findings);
    }
  } finally {
    TextEncoder.prototype.encode = origEncode;
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    for (const angle22_5Units of [-2, -1, 1, 2] as const) {
      assert.equal(
        validateProjectDocument(docWith({ rotation: { axis, angle22_5Units } })).valid,
        true,
      );
    }
  }
  const rotPath = `${nodePath}.orientedBox.rotation`;
  for (const [rotation, offendingPath] of [
    [{ axis: ['x'], angle22_5Units: 2 }, `${rotPath}.axis`],
    [{ axis: 'X', angle22_5Units: 2 }, `${rotPath}.axis`],
    [{ axis: 'z', angle22_5Units: '2' }, `${rotPath}.angle22_5Units`],
    [{ axis: 'z', angle22_5Units: true }, `${rotPath}.angle22_5Units`],
    [{ axis: 'z', angle22_5Units: [1] }, `${rotPath}.angle22_5Units`],
    [{ axis: 'z', angle22_5Units: 0 }, `${rotPath}.angle22_5Units`],
    [{ axis: 'z', angle22_5Units: 3 }, `${rotPath}.angle22_5Units`],
  ] as const) {
    const report = validateProjectDocument(docWith({ rotation }));
    assert.equal(report.valid, false);
    assert.deepEqual(
      report.findings.filter((f) => f.severity === 'error').map((f) => f.path),
      [offendingPath],
    );
  }
}

// 3. Headless GLB parsing without leaking globalThis.self & buffer slicing semantics.
const runGlbLoad = async (): Promise<void> => {
  const texturedGlb = (withImageUri = true): Uint8Array =>
    encodeGlbContainer(
      {
        asset: { version: '2.0' },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
        accessors: [
          { componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0, 0, 0] },
        ],
        materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
        textures: [{ source: 0 }],
        images: [
          withImageUri
            ? {
                uri: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=',
              }
            : {},
        ],
      },
      new Uint8Array(),
    );
  const selfBefore = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const pending = [parseGlbBytes(texturedGlb()), parseGlbBytes(texturedGlb())];
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'self'), selfBefore);
  for (const { scene } of await Promise.all(pending)) {
    const mesh = scene.children[0];
    assert.ok(
      mesh &&
        isThreeMesh(mesh) &&
        !Array.isArray(mesh.material) &&
        isThreeStandardMaterial(mesh.material),
    );
    assert.ok(mesh.material.map?.isTexture && mesh.material.map.flipY === false);
    disposeGlbTree(scene);
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'self'), selfBefore);
  await assert.rejects(parseGlbBytes(texturedGlb(false)), /missing URI and bufferView/);
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'self'), selfBefore);

  const failure = new Error('parser rejected test bytes');
  const parse = mock.method(GLTFLoader.prototype, 'parseAsync', () => Promise.reject(failure));
  const parseInput = async (bytes: Uint8Array): Promise<ArrayBuffer> => {
    await assert.rejects(parseGlbBytes(bytes), (error) => error === failure);
    const data = parse.mock.calls.at(-1)?.arguments[0];
    assert.ok(data instanceof ArrayBuffer);
    return data;
  };
  try {
    const full = new Uint8Array([1, 2, 3]);
    assert.strictEqual(await parseInput(full), full.buffer);
    const padded = new Uint8Array([98, 1, 2, 3, 99]);
    assert.deepEqual(new Uint8Array(await parseInput(padded.subarray(1, 4))), full);
    assert.deepEqual(
      new Uint8Array(await parseInput(padded.subarray(0, 2))),
      padded.subarray(0, 2),
    );
    const shared = new Uint8Array(new SharedArrayBuffer(full.byteLength));
    shared.set(full);
    assert.deepEqual(new Uint8Array(await parseInput(shared)), full);
    assert.equal((globalThis as { self?: unknown }).self, undefined);
  } finally {
    parse.mock.restore();
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'self'), selfBefore);
  console.log('geometry: measurement, oriented cube and headless glb load ok');
};

registerTest(runGlbLoad());
