import { mock } from 'node:test';
import assert from 'node:assert/strict';

import { adaptProjectForExport } from '../../src/export/adapter';
import { ProjectExportError } from '../../src/export/contract';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import * as geckoApi from '../../src/export/targets/geckolib5/exporter';
import { buildGltf } from '../../src/export/targets/gltf/gltfDocument';
import { createGltfBundle } from '../../src/export/targets/gltf/bundle';
import {
  buildMinecraftJavaModel,
  buildMinecraftJavaBlockState,
  buildMinecraftJavaPackMetadata,
} from '../../src/export/targets/javaBlock/exporter';
import type { AssetProject } from '../../src/project/asset';
import { exportProject } from './fixture';

const project = exportProject(undefined, 'profile-snapshot');
const oversizedAnimationProject: AssetProject = {
  ...project,
  document: structuredClone(project.document),
};
const oversizedClipId = 'oversized';
oversizedAnimationProject.document.animations = {
  [oversizedClipId]: {
    id: oversizedClipId,
    name: oversizedClipId,
    durationSeconds: Number.MAX_VALUE,
    fps: Number.MAX_VALUE,
    loop: 'once',
    channels: {},
    triggers: {},
  },
};
let oversizedTargetError: ProjectExportError | undefined;
assert.throws(
  () =>
    validateExportTarget(
      oversizedAnimationProject.document,
      { target: 'glb', modelPath: 'oversized_animation' },
      {
        profileId: 'gltf.2',
        errorMessage: 'oversized animation validation failed.',
      },
    ),
  (error: unknown) => {
    if (!(error instanceof ProjectExportError)) return false;
    oversizedTargetError = error;
    return true;
  },
);
assert.ok(
  oversizedTargetError?.findings.some(
    (finding) =>
      finding.code === 'format.unsupported_data' &&
      finding.path === `animations.${oversizedClipId}.durationSeconds`,
  ),
  'Target preflight must reject unbounded duration*FPS before a builder allocates samples.',
);
const hiddenAnimationProject: AssetProject = {
  ...project,
  id: 'profile-snapshot-hidden-animation',
  document: structuredClone(project.document),
};
hiddenAnimationProject.document.scene.nodes = {
  ...hiddenAnimationProject.document.scene.nodes,
  root: {
    ...hiddenAnimationProject.document.scene.nodes.root!,
    visible: false,
  },
};
hiddenAnimationProject.document.animations = {
  idle: {
    id: 'idle',
    name: 'idle',
    durationSeconds: 1,
    fps: 1,
    loop: 'once',
    channels: {
      rotate: {
        id: 'rotate',
        targetNodeId: 'root',
        property: 'rotation',
        rotationSpace: 'bone',
        keys: [
          {
            id: 'key',
            timeSeconds: 0,
            value: [0, 0, 0],
            interpolation: 'linear',
          },
        ],
      },
    },
    triggers: {},
  },
};
for (const [target, profileId, targetName] of [
  ['glb', 'gltf.2', 'glTF'],
  ['bedrock', 'minecraft.bedrock', 'Bedrock'],
  ['geckolib5', 'minecraft.java.geckolib5', 'GeckoLib 5'],
] as const) {
  const adapter =
    target === 'glb'
      ? ({ target, modelPath: 'hidden_animation' } as const)
      : ({ target, namespace: 'ashfox', modelPath: 'hidden_animation' } as const);
  assert.throws(
    () =>
      validateExportTarget(hiddenAnimationProject.document, adapter, {
        profileId,
        errorMessage: `${targetName} hidden animation validation failed.`,
      }),
    (error: unknown) =>
      error instanceof ProjectExportError &&
      error.findings.filter(
        (finding) =>
          finding.code === 'format.unsupported_data' &&
          finding.path.startsWith('animations.idle.channels.') &&
          finding.message.includes(targetName) &&
          finding.message.includes('hidden'),
      ).length === 1,
    `${targetName} must reject hidden animation targets instead of dropping them.`,
  );
}
assert.equal('buildGeckoLib5Geometry' in geckoApi, false);
assert.equal(
  'buildGeckoLib5Animations' in geckoApi,
  false,
  'Unsealed Gecko builders must not remain deep-callable.',
);

const glbInput = {
  target: 'glb',
  modelPath: 'profile_snapshot',
} as const;
const glb = adaptProjectForExport(project.document, glbInput);
assert.throws(() => buildGltf(glb), /sealed validated/u);
const { validation: validatedGlb } = validateExportTarget(project.document, glbInput, {
  profileId: 'gltf.2',
  errorMessage: 'glTF validation failed.',
});
assert.notEqual(validatedGlb.document, glb);
assert.equal(Object.isFrozen(validatedGlb.document), true);
assert.equal(Object.isFrozen(validatedGlb.profile), true);
assert.equal(buildGltf(validatedGlb.document).document.asset.version, '2.0');
assert.throws(
  () => buildGltf({ ...validatedGlb.document }),
  /sealed validated/u,
  'A shallow document clone must lose the target seal.',
);
const gltfCompiled = buildGltf(validatedGlb.document);
assert.doesNotThrow(() =>
  createGltfBundle(
    validatedGlb.document,
    project.build,
    gltfCompiled,
    validatedGlb.findings,
    validatedGlb.animationCapabilities,
  ),
);
assert.throws(
  () =>
    createGltfBundle(
      { ...validatedGlb.document },
      project.build,
      gltfCompiled,
      validatedGlb.findings,
      validatedGlb.animationCapabilities,
    ),
  /sealed validated/u,
);
Reflect.set(glb.formatProfile, 'version', '9.9');
assert.equal(
  buildGltf(validatedGlb.document).document.asset.version,
  '2.0',
  'Mutation of the caller profile must not change a sealed build.',
);

const sparseRoots = [...glb.scene.roots];
delete sparseRoots[0];
assert.throws(
  () =>
    validateExportTarget(
      {
        ...project.document,
        scene: {
          ...project.document.scene,
          roots: sparseRoots,
        },
      } as never,
      glbInput,
      { profileId: 'gltf.2', errorMessage: 'sparse roots' },
    ),
  (error: unknown) =>
    error instanceof ProjectExportError &&
    error.findings.some((finding) => finding.path === 'document.scene.roots'),
);

const geckoInput = {
  target: 'geckolib5',
  namespace: 'ashfox',
  modelPath: 'profile_snapshot',
} as const;
const gecko = adaptProjectForExport(project.document, geckoInput);
const { validation: validatedGecko } = validateExportTarget(project.document, geckoInput, {
  profileId: 'minecraft.java.geckolib5',
  errorMessage: 'GeckoLib validation failed.',
});
assert.throws(
  () => buildGltf(validatedGecko.document),
  /sealed validated/u,
  'A cross-target validated document must not satisfy another builder.',
);

const javaInput = {
  target: 'java_block',
  namespace: 'ashfox',
  modelPath: 'profile_snapshot',
} as const;
const java = adaptProjectForExport(project.document, javaInput);
assert.throws(() => buildMinecraftJavaModel(java), /sealed validated/u);
assert.throws(() => buildMinecraftJavaBlockState(java), /sealed validated/u);
assert.throws(() => buildMinecraftJavaPackMetadata(java), /sealed validated/u);

// Inject a malformed derived profile without accepting delivery views at the canonical boundary.
const profiles: typeof import('../../src/export/compatibility/profiles') = require('../../src/export/compatibility/profiles');
const withProfile = (profile: unknown, run: () => void) => {
  const replacement = mock.getter(
    profiles,
    'exportProfileForAdapter',
    () => () => profile as never,
  );
  try {
    run();
  } finally {
    replacement.mock.restore();
  }
};
for (const [base, adapter, mismatches] of [
  [
    validatedGlb.document,
    glbInput,
    [
      ['container', 'gltf', 'glb requires the current canonical container value glb.'],
      [
        'imageStorage',
        'external',
        'glb requires the current canonical imageStorage value embedded.',
      ],
      ['version', '9.9', 'glb requires the current canonical version value 2.0.'],
    ],
  ],
  [
    java,
    javaInput,
    [
      ['minecraftVersion', '1.0', 'Use the current version: 26.2.'],
      ['modelKind', 'item', 'Java 26.2 requires the current canonical model kind block.'],
      ['resourcePackFormat', 1, 'Java 26.2 requires resource pack format 88.'],
    ],
  ],
] as const) {
  const target = { profileId: base.formatProfile.id, errorMessage: 'Invalid export profile.' };
  assert.doesNotThrow(() => validateExportTarget(project.document, adapter, target));
  for (const changes of [...mismatches.map((mismatch) => [mismatch]), mismatches]) {
    const invalid = structuredClone(project.document);
    const profile = structuredClone(base.formatProfile);
    for (const [field, value] of changes) {
      assert.equal(Reflect.set(profile, field, value), true);
    }
    const combined = changes.length === mismatches.length;
    const cube = Object.values(invalid.scene.nodes).find((node) => node.kind === 'cube');
    assert.ok(cube);
    if (combined) {
      Reflect.set(profile, 'modelPath', '../invalid');
      Reflect.set(cube, 'mirror', true);
      invalid.animations = oversizedAnimationProject.document.animations;
    }
    assert.throws(
      () => withProfile(profile, () => validateExportTarget(invalid, adapter, target)),
      (error: unknown) => {
        assert.ok(error instanceof ProjectExportError);
        const fixed = error.findings.filter(({ path }) =>
          mismatches.some(([field]) => path === `formatProfile.${field}`),
        );
        assert.ok(
          fixed.every((f) => f.code === 'format.unsupported_data' && f.severity === 'error'),
        );
        assert.deepEqual(
          fixed.map(({ path, fix, message }) => [path, fix ?? message]),
          changes.map(([field, , guidance]) => [`formatProfile.${field}`, guidance]),
        );
        if (combined) {
          for (const [path, code] of [
            ['formatProfile.modelPath', 'format.invalid_resource_path'],
            [`scene.nodes.${cube.id}.mirror`, 'format.unsupported_data'],
            [`animations.${oversizedClipId}.durationSeconds`, 'format.unsupported_data'],
          ]) {
            assert.ok(
              error.findings.some((finding) => finding.path === path && finding.code === code),
              path,
            );
          }
        }
        return true;
      },
    );
  }
}

for (const extra of [{ version: '5' }, { extra: true }]) {
  assert.throws(
    () =>
      withProfile({ ...gecko.formatProfile, ...extra }, () =>
        geckoApi.exportGeckoLib5(project.document, geckoInput, project.build),
      ),
    (error: unknown) =>
      error instanceof ProjectExportError && error.findings.some((f) => f.path === 'formatProfile'),
  );
}
for (const visibleBounds of [
  null,
  { width: 1, height: 1, offset: [0, 0] },
  { width: 1, height: 1, offset: [0, 0, 0], extra: true },
]) {
  assert.throws(
    () =>
      withProfile({ ...gecko.formatProfile, visibleBounds }, () =>
        geckoApi.exportGeckoLib5(project.document, geckoInput, project.build),
      ),
    (error: unknown) =>
      error instanceof ProjectExportError &&
      error.findings.some((f) => f.path.startsWith('formatProfile.visibleBounds')),
  );
}
for (const id of ['toString', 'constructor', '__proto__']) {
  assert.throws(
    () =>
      withProfile({ ...gecko.formatProfile, id }, () =>
        geckoApi.exportGeckoLib5(project.document, geckoInput, project.build),
      ),
    (error: unknown) =>
      error instanceof ProjectExportError &&
      error.findings.some((finding) => finding.path === 'formatProfile.id'),
  );
}

console.log('export profile validation and builder seal ok');
