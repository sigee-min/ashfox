import assert from 'node:assert/strict';

import {
  compileAssetWorkspaceEntry,
  openAssetProject,
  validateProjectDocument,
} from '../../../src';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './fixture';

const selector = Object.freeze({ packageName: 'wolf', entryName: 'wolf' });
const first = compileAssetWorkspaceEntry(validAssetWorkspace(), selector);
const second = compileAssetWorkspaceEntry(validAssetWorkspace(), selector);
assert.equal(first.ok, true, first.ok ? '' : first.diagnostics.map((item) => item.code).join(', '));
assert.equal(
  second.ok,
  true,
  second.ok ? '' : second.diagnostics.map((item) => item.code).join(', '),
);
if (first.ok && second.ok) {
  assert.deepEqual(Object.keys(first).sort(), ['build', 'model', 'ok']);
  assert.deepEqual(first, second, 'same workspace entry must compile byte-identically');
  assert.equal(first.model.textureDensity, 16);
  assert.deepEqual(first.model.textureResolution, [16, 8]);
  assert.equal(Object.keys(first.model.scene.nodes).length, 2);
  assert.equal(Object.keys(first.model.textures).length, 1);
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.model));
  assert.ok(Object.isFrozen(first.model.scene.nodes));
  assert.match(first.build.productHash, /^sha256:[0-9a-f]{64}$/u);
}

const opened = openAssetProject({
  workspace: validAssetWorkspace(),
  entry: selector,
  identity: {
    id: 'project:wolf',
    revision: 'revision:1',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
});
assert.equal(
  opened.ok,
  true,
  opened.ok ? '' : opened.diagnostics.map((item) => item.code).join(', '),
);
if (opened.ok) {
  assert.deepEqual(Object.keys(opened.project).sort(), [
    'build',
    'createdAt',
    'document',
    'entry',
    'id',
    'revision',
    'updatedAt',
    'workspace',
  ]);
  assert.ok(Object.isFrozen(opened.project));
  assert.ok(Object.isFrozen(opened.project.workspace));
}

const invalid = compileAssetWorkspaceEntry(validAssetWorkspace('ashfox 1\nmodel wolf {'), selector);
assert.equal(invalid.ok, false);
if (!invalid.ok) {
  assert.deepEqual(Object.keys(invalid).sort(), ['diagnostics', 'ok']);
  assert.ok(invalid.diagnostics[0]?.source?.path === 'wolf/main.ashfox');
}

const hostileWorkspace = new Proxy(validAssetWorkspace(), {
  get(target, property, receiver) {
    if (property === 'manifest') throw new Error('hostile getter');
    return Reflect.get(target, property, receiver);
  },
});
const hostile = compileAssetWorkspaceEntry(hostileWorkspace, selector);
assert.equal(hostile.ok, false, 'public compilation must contain hostile object access');
if (!hostile.ok) {
  assert.deepEqual(Object.keys(hostile).sort(), ['diagnostics', 'ok']);
  assert.deepEqual(
    hostile.diagnostics.map((item) => item.code),
    ['asset.compiler-failure'],
  );
}

const openUnknownKey = openAssetProject({
  workspace: validAssetWorkspace(),
  entry: selector,
  identity: {
    id: 'project:wolf',
    revision: 'revision:1',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  extra: true,
} as never);
assert.equal(openUnknownKey.ok, false, 'asset project input must reject unknown top-level keys');

const selectorUnknownKey = compileAssetWorkspaceEntry(validAssetWorkspace(), {
  ...selector,
  extra: true,
} as never);
assert.equal(selectorUnknownKey.ok, false, 'entry selection must reject unknown keys');

console.log('asset workspace entry compilation ok');

// Box bounds, exact numeric limits, negative inflate and canonical document validation.
{
  const maxExact = BigInt('0x1' + '0'.repeat(128)) - 1n;
  const origin = 'at = (-2u, 0u, -2u);';
  const size = 'size = (4u, 4u, 4u);';
  for (const kind of ['cube', 'taper', 'wedge']) {
    const extra =
      kind === 'taper'
        ? 'top_scale = (0.5, 0.5); axis = y;'
        : kind === 'wedge'
          ? 'slope = north;'
          : '';
    const source = VALID_ASSET_SOURCE.replace('cube torso {', `${kind} torso { ${extra}`);
    const check = (original: string, replacement: string, code: string, owner = replacement) => {
      const input = source.replace(original, replacement);
      assert.notEqual(input, source);
      const result = compileAssetWorkspaceEntry(validAssetWorkspace(input), selector);
      assert.equal(result.ok, false, `${kind} ${replacement}`);
      if (result.ok) return;
      assert.deepEqual(
        result.diagnostics.map((item) => item.code),
        [code],
        JSON.stringify(result.diagnostics),
      );
      const location = result.diagnostics[0]!.source;
      assert.equal(location?.path, 'wolf/main.ashfox');
      assert.equal(location?.start.offset, input.indexOf(owner), `${kind} ${replacement}`);
    };
    check(origin, 'at = (9007199254740991u, 0u, 0u);', 'asset.value.unsafe-number', size);
    check(origin, 'at = (-9007199254740992u, 0u, 0u);', 'asset.value.unsafe-number');
    check(origin, `at = (${maxExact}u, 0u, 0u);`, 'asset.geometry-size', size);
    check(size, 'size = (4u, 0u, 4u);', 'asset.geometry-size');
    check(size, 'size = (-4u, 4u, 4u);', 'asset.geometry-size');
    check(size, 'size = (4u, 2.5u, 4u);', 'asset.geometry-size');
    for (const amount of ['-2u', '-3u']) {
      const inflate = `inflate = ${amount};`;
      check(size, `${size} ${inflate}`, 'asset.geometry-inflate', inflate);
    }
    for (const inflation of ['', 'inflate = -1.5u;']) {
      const valid = source.replace(size, `${size} ${inflation}`);
      assert.equal(compileAssetWorkspaceEntry(validAssetWorkspace(valid), selector).ok, true, kind);
    }
  }
  const shrunkSource = VALID_ASSET_SOURCE.replace(size, `${size} inflate = -1.5u;`);
  const shrunkOpen = openAssetProject({
    workspace: validAssetWorkspace(shrunkSource),
    entry: selector,
    identity: { id: 'wolf', revision: 'revision-1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(shrunkOpen.ok, true);
  if (shrunkOpen.ok) {
    const document = shrunkOpen.project.document;
    assert.equal(validateProjectDocument(document).valid, true);
    const cubeId = Object.keys(document.scene.nodes).find(
      (id) => document.scene.nodes[id]!.kind === 'cube',
    )!;
    const cube = document.scene.nodes[cubeId]!;
    const verdict = validateProjectDocument({
      ...document,
      scene: {
        ...document.scene,
        nodes: { ...document.scene.nodes, [cubeId]: { ...cube, inflate: -2.5 } },
      },
    });
    assert.equal(verdict.valid, false);
    assert.ok(JSON.stringify(verdict).includes('cube.invalid_inflate'));
  }
}

// Scalar multiplication with ratio and integer/plain must type as ratio.
{
  const ratioDesign = `  design Ratios {
    half: ratio = 0.5;
    one: ratio = 1.0;
    count: integer = 2;
    ratio_by_int: ratio = Ratios.half * Ratios.count;
    int_by_ratio: ratio = Ratios.count * Ratios.half;
    check ratio_by_int_ok = Ratios.ratio_by_int == Ratios.one;
    check int_by_ratio_ok = Ratios.int_by_ratio == Ratios.one;
  }
  export resource CreatureRig`;
  const source = VALID_ASSET_SOURCE.replace('  export resource CreatureRig', ratioDesign);
  assert.notEqual(source, VALID_ASSET_SOURCE);
  const result = compileAssetWorkspaceEntry(validAssetWorkspace(source), selector);
  assert.equal(
    result.ok,
    true,
    result.ok ? '' : result.diagnostics.map((item) => `${item.code}: ${item.message}`).join('; '),
  );

  const plainSource = VALID_ASSET_SOURCE.replace(
    '  export resource CreatureRig',
    `  design Ratios {
    half: ratio = 0.5;
    ratio_by_plain: ratio = Ratios.half * 1.5;
  }
  export resource CreatureRig`,
  );
  const plainResult = compileAssetWorkspaceEntry(validAssetWorkspace(plainSource), selector);
  assert.equal(plainResult.ok, false);
  if (!plainResult.ok) {
    assert.deepEqual(
      plainResult.diagnostics.map((item) => item.code),
      ['asset.value.invalid-type'],
    );
  }
}
