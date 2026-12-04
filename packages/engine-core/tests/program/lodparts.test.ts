import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  openAssetProject,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
  type ProjectDocument,
  type SceneNode,
} from '../../src';
import { adaptProjectForExport } from '../../src/export/adapter';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { compileOpaqueCubeFaceOcclusion } from '../../src/export/occlusion/cube';
import { buildRestMaps, computeWorldMatrices } from '../../src/export/targets/gltf/scene';
import {
  buildModelLod1Document,
  buildModelLod2Mesh,
} from '../../src/export/targets/gltf/lod/modelLod';
import { computeModelBoundsAndPartSizes } from '../../src/export/targets/gltf/lod/modelLodShell';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const walk = (dir: string, rel: string, keep: (p: string) => boolean, out: DirectoryFile[]) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'dist' || e.name === 'build' || (!rel && e.name === 'packs')) continue;
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, next, keep, out);
    else if (e.name.endsWith('.ashfox') && keep(next))
      out.push({ path: next, source: fs.readFileSync(full, 'utf8') });
  }
  return out;
};

let showcase: ReturnType<typeof compileDirectoryWorkspace> | undefined;
const compileShowcase = () => {
  if (showcase) return showcase;
  const std = new Map<string, string>();
  for (const f of walk(path.join(REPO_ROOT, 'library/std'), '', () => true, [])) {
    const spec = virtualLibrarySpecifierFromPath(`library/std/${f.path}`);
    if (spec) std.set(spec, f.source);
  }
  const dir = path.join(REPO_ROOT, 'showcase');
  const files = walk(dir, '', (p) => !p.startsWith('.ashfox'), []);
  const ws = fs.readFileSync(path.join(dir, '.ashfoxworkspace'), 'utf8');
  return (showcase = compileDirectoryWorkspace(ws, files, std));
};

const loadShowcaseModel = (entryName: string): ProjectDocument => {
  const compiled = compileShowcase();
  assert.ok(compiled.ok);
  const prod = compiled.products.find((p) => p.kind === 'model' && p.entry.entryName === entryName);
  assert.ok(prod && prod.kind === 'model');
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: entryName, revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.ok(opened.ok);
  const adapted = adaptProjectForExport(opened.project.document, {
    target: 'glb',
    modelPath: entryName,
  });
  return validateExportTarget(adapted, { profileId: 'gltf.2', errorMessage: 'err' }).document;
};

const withNodes = (doc: ProjectDocument, extra: readonly SceneNode[]): ProjectDocument => {
  // Node identity carries the sealed canonical bone frame, so share existing nodes.
  const nodes: Record<string, SceneNode> = { ...doc.scene.nodes };
  for (const n of extra) nodes[n.id] = n;
  return { ...doc, scene: { roots: [...doc.scene.roots], nodes } };
};

const worldOf = (doc: ProjectDocument, id: string): number[] => {
  const ordered = Object.values(doc.scene.nodes);
  const r = buildRestMaps(ordered, doc, 1 / 16);
  const w = computeWorldMatrices(
    ordered,
    r.restTranslationById,
    r.restRotationById,
    r.restScaleById,
  );
  return [...w.get(id)!].map((v) => Math.round(v * 1e6) / 1e6);
};

const largestAxisCube = (doc: ProjectDocument) => {
  const occ = compileOpaqueCubeFaceOcclusion(doc);
  const animated = new Set(
    Object.values(doc.animations).flatMap((c) =>
      Object.values(c.channels).map((ch) => ch.targetNodeId),
    ),
  );
  return [...computeModelBoundsAndPartSizes(doc).parts.values()]
    .filter((p) => p.kind === 'cube' && !occ.has(p.id) && !animated.has(p.id))
    .map((p) => doc.scene.nodes[p.id]!)
    .filter((n) => n.kind === 'cube' && n.geometryMode === 'axis-box')
    .sort((a, b) => {
      const va = computeModelBoundsAndPartSizes(doc).parts.get(a.id)!.volume;
      return computeModelBoundsAndPartSizes(doc).parts.get(b.id)!.volume - va;
    })[0]!;
};

// #R6-12: plane-only models and plane parts survive every LOD tier.
const testPlanesSurviveLod = (doc: ProjectDocument): void => {
  const planes = Object.values(doc.scene.nodes).filter((n) => n.kind === 'plane');
  assert.ok(planes.length > 0, 'fixture needs plane parts');
  const keepIds = new Set<string>();
  for (const p of planes)
    for (
      let c: SceneNode | undefined = p;
      c;
      c = c.parentId ? doc.scene.nodes[c.parentId] : undefined
    )
      keepIds.add(c.id);
  const nodes: Record<string, SceneNode> = {};
  for (const id of keepIds) nodes[id] = doc.scene.nodes[id]!;
  const planeOnly: ProjectDocument = {
    ...doc,
    scene: { roots: doc.scene.roots.filter((r) => keepIds.has(r)), nodes },
    animations: {},
  };
  const lod1 = buildModelLod1Document(planeOnly);
  assert.ok(
    Object.values(lod1.scene.nodes).some((n) => n.kind === 'plane'),
    'LOD1 kept no planes',
  );
  const lod2 = buildModelLod2Mesh(planeOnly);
  assert.ok(lod2.partCount > 0 && lod2.indices.length > 0, 'plane-only LOD2 is empty');
};

// #R6-13: flattening a positioned leaf bone leaves retained parts where LOD0 had them.
const testFlattenKeepsWorldTransform = (doc: ProjectDocument): void => {
  const root = Object.values(doc.scene.nodes).find(
    (n) => n.kind === 'bone' && n.parentId === null,
  )!;
  const big = largestAxisCube(doc);
  const bone: SceneNode = {
    id: '__flat_bone',
    name: '__flat_bone',
    kind: 'bone',
    parentId: root.id,
    visible: true,
    transform: { position: [3, 2, -1], rotation: [0, 0, 0], scale: [1, 1, 1], pivot: [1, 4, 2] },
  };
  const part = {
    ...structuredClone(big),
    id: '__flat_part',
    name: '__flat_part',
    parentId: bone.id,
  };
  const lod0 = withNodes(doc, [bone, part as SceneNode]);
  const lod1 = buildModelLod1Document(lod0);
  assert.equal(lod1.scene.nodes.__flat_bone, undefined, 'fixture bone must be flattened');
  assert.ok(lod1.scene.nodes.__flat_part, 'fixture part must be retained');
  assert.deepEqual(worldOf(lod1, '__flat_part'), worldOf(lod0, '__flat_part'));
};

// #R6-14: a part pruned from LOD2 must not cull faces of retained parts (no holes).
const testLod2OcclusionUsesRetainedParts = (doc: ProjectDocument): void => {
  const a = largestAxisCube(doc);
  if (a.kind !== 'cube' || a.geometryMode !== 'axis-box') throw new Error('fixture');
  const { from, to } = a.bounds;
  const zMax = Math.max(from[2], to[2]);
  const plate = {
    ...structuredClone(a),
    id: '__plate',
    name: '__plate',
    bounds: {
      from: [Math.min(from[0], to[0]), Math.min(from[1], to[1]), zMax] as [number, number, number],
      to: [Math.max(from[0], to[0]), Math.max(from[1], to[1]), zMax + 0.01] as [
        number,
        number,
        number,
      ],
    },
  } as SceneNode;
  const covered = withNodes(doc, [plate]);
  assert.ok(compileOpaqueCubeFaceOcclusion(covered).get(a.id)?.size, 'plate must occlude in LOD0');
  const bare = buildModelLod2Mesh(doc);
  const lod2 = buildModelLod2Mesh(covered);
  assert.equal(lod2.partCount, bare.partCount, 'thin plate must be pruned from LOD2');
  assert.deepEqual(lod2.indices, bare.indices, 'LOD2 face set changed by a pruned part');
  assert.deepEqual(lod2.positions, bare.positions);
};

const fox = loadShowcaseModel('red_fox');
testFlattenKeepsWorldTransform(fox);
testLod2OcclusionUsesRetainedParts(fox);
testPlanesSurviveLod(loadShowcaseModel('griffin_boss'));
console.log('ashfox model lod part tests ok');
