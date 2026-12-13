import assert from 'node:assert/strict';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { indexEyeOwners } from '../../src/audit/model/eyeOwners';
import type { CompiledModel } from '../../src/model/compiled';
import { IDENTITY_TRANSFORM, type SceneNode, type SceneGraph } from '../../src/model/scene';
import { createProjectDocument } from '../../src/project/create';
import { validateScene } from '../../src/validation/scene/validate';

const hierarchy = (slot: SceneNode, depth: number, cycle: boolean, roll: number): SceneGraph => {
  const nodes: Record<string, SceneNode> = { [slot.id]: { ...slot, parentId: 'b0' } };
  const root = 'b' + (depth - 1);
  for (let i = 0; i < depth; i++) {
    const id = 'b' + i;
    nodes[id] = {
      id,
      kind: 'bone',
      name: id,
      visible: true,
      parentId: id === root ? (cycle ? 'b0' : null) : 'b' + (i + 1),
      transform: { ...IDENTITY_TRANSFORM, rotation: [0, 0, id === root ? roll : 0] },
    };
  }
  return { nodes, roots: cycle ? [] : [root] };
};

export const checkHierarchy = (model: CompiledModel, slot: SceneNode) => {
  const document = createProjectDocument({
    id: 'hierarchy',
    name: 'hierarchy',
    revision: 'first',
    createdAt: '2026-12-03T00:00:00.000Z',
  });
  const validate = (scene: SceneGraph) => {
    const errors: string[] = [];
    validateScene(
      { ...document, scene, textures: model.textures },
      (finding) => errors.push(finding.code + ' ' + finding.path),
      () => {},
    );
    return errors;
  };
  const center = (depth: number, roll: number) => {
    const scene = hierarchy(slot, depth, false, roll);
    assert.deepEqual(validate(scene), []);
    const geometry = analyzeSceneGeometry(scene, model.textures);
    assert.equal(geometry.maxBoneDepth, depth);
    const owners = indexEyeOwners(geometry, scene.roots);
    const expression = owners.expressions()[0]!;
    assert.equal(owners.head(expression.parentId), scene.roots[0]);
    return expression.center;
  };
  const expected = center(1, 90);
  assert.notDeepEqual(expected, center(1, 0));
  for (const depth of [127, 128, 129, 12000]) {
    assert.deepEqual(center(depth, 90), expected);
    const cycle = hierarchy(slot, depth, true, 90);
    assert.deepEqual(validate(cycle), ['scene.parent_cycle scene.nodes.b0.parentId']);
    assert.equal(analyzeSceneGeometry(cycle, model.textures).obbs.length, 0);
  }
};
