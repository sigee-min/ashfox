import assert from 'node:assert/strict';

import { adaptProjectForExport } from '../../src/export/adapter';
import { ProjectExportError } from '../../src/export/contract';
import {
  exportCompatibilityFor,
  requiredJavaResourcePackFormat,
} from '../../src/export/compatibility';
import { exportProfileForAdapter } from '../../src/export/compatibility/profiles';
import { buildMinecraftGeometry } from '../../src/export/minecraft/geometry';
import { computeMinecraftVisibleBounds } from '../../src/export/minecraft/visibleBounds';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { exportMinecraftBedrock } from '../../src/export/targets/bedrock/exporter';
import { exportGeckoLib5 } from '../../src/export/targets/geckolib5/exporter';
import type { ProjectDocument } from '../../src/model';
import type {
  ExportFormatProfile,
  MinecraftBedrockExportProfile,
  MinecraftJavaGeckoLib5ExportProfile,
} from '../../src/model/exportFormat';
import { ExportAdapterInputError, type ExportAdapterInput } from '../../src/project/exportInput';
import { exportProject } from './fixture';

const frame = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';
const source = `ashfox 1
model wolf {
  resource R : rig_contract {
    handedness = right;
    ${frame}
    joint root { parent = none; role = root; ${frame} channels = rotation; mirror = none; }
  }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); ${frame} } }
  resource Skin : surface_contract {
    chart a { layout = box; coverage = opaque; }
    chart b { layout = box; coverage = opaque; }
    chart c { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface red: Skin {
    material = opaque;
    texture tex {
      background = bg; background_alpha = 255;
      palette { bg = #101010; coat = (#402010, #804020, #c06030); }
      chart a { layout = box; fill = coat; }
      chart b { layout = box; fill = coat; }
      chart c { layout = box; fill = coat; }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube plain { at = (-2u, 0u, -2u); size = (4u, 40u, 4u); surface = skin.a; }
        cube mirrored { at = (4u, 0u, 0u); size = (2u, 3u, 1u); mirror = true; surface = skin.b; }
        cube holed {
          at = (-6u, 0u, 0u); size = (2u, 3u, 1u); surface = skin.c;
          face east { enabled = false; }
        }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use body : Body { skeleton = R; skin = red; }
}`;

const { document, build } = exportProject(source, 'actor-parity');
const nodes = document.scene.nodes;

// #R2-13: box UV only where it is exact for every target; mirror is baked.
const plain = nodes['body/root/plain'];
const mirrored = nodes['body/root/mirrored'];
const holed = nodes['body/root/holed'];
assert.ok(plain?.kind === 'cube' && mirrored?.kind === 'cube' && holed?.kind === 'cube');
assert.equal(plain.boxUv, true);
assert.equal(mirrored.boxUv, false);
assert.equal(mirrored.mirror, false, 'mirror must be baked, never left for targets to interpret');
const westUv = mirrored.faces.west.uv!;
assert.ok(westUv[0] > westUv[2], 'baked mirror flips the face U axis');
assert.equal(holed.boxUv, false, 'a disabled face cannot be expressed by box UV');
assert.equal(holed.faces.east.enabled, false);

const adapt = (doc: ProjectDocument) =>
  adaptProjectForExport(doc, { target: 'bedrock', namespace: 'demo', modelPath: 'parity' });

// Clipless Bedrock bundles omit animation, while GeckoLib 5 requires an empty animation file.
assert.deepEqual(Object.keys(document.animations), []);
const bedrockBundle = exportMinecraftBedrock(adapt(document), build);
assert.deepEqual(bedrockBundle.entrypoints, ['models/entity/parity.geo.json']);
assert.ok(!bedrockBundle.files.some((file) => file.role === 'animation'));

const geckoBundle = exportGeckoLib5(
  adaptProjectForExport(document, { target: 'geckolib5', namespace: 'demo', modelPath: 'parity' }),
  build,
);
const geckoAnimationPath = 'assets/demo/geckolib/animations/entity/parity.animation.json';
assert.deepEqual(geckoBundle.entrypoints, [
  'assets/demo/geckolib/models/entity/parity.geo.json',
  geckoAnimationPath,
]);
const geckoAnimation = geckoBundle.files.find((file) => file.path === geckoAnimationPath);
assert.ok(geckoAnimation?.kind === 'json' && geckoAnimation.role === 'animation');
assert.deepEqual(JSON.parse(geckoAnimation.text).animations, {});

// #R2-15: visible bounds always emitted, derived from the exported geometry.
const validated = validateExportTarget(adapt(document), {
  profileId: 'minecraft.bedrock',
  errorMessage: 'Bedrock parity validation failed.',
});
const geometry = buildMinecraftGeometry(validated.document, {
  formatVersion: '1.21.0',
  identifier: 'geometry.parity',
});
const description = geometry['minecraft:geometry'][0]!.description;
assert.ok((description.visible_bounds_height ?? 0) >= 3, JSON.stringify(description));
assert.ok((description.visible_bounds_width ?? 0) >= 1);
const upright = computeMinecraftVisibleBounds([
  { name: 'b', cubes: [{ origin: [-8, 0, -8], size: [16, 40, 16] }] },
]);
assert.deepEqual(upright, { width: 1, height: 3, offset: [0, 1.5, 0] });
const tipped = computeMinecraftVisibleBounds([
  {
    name: 'b',
    pivot: [0, 0, 0],
    rotation: [0, 0, 90],
    cubes: [{ origin: [-1, 0, -1], size: [2, 40, 2] }],
  },
]);
assert.ok(tipped.width >= 5, 'a tipped-over pole must stay inside the culling bounds');

// #R2-12: one UV space cannot express per-face texture identity.
const twoTextures = structuredClone(document) as ProjectDocument;
const [textureId, texture] = Object.entries(twoTextures.textures)[0]!;
const secondId = `${textureId}_glow`;
(twoTextures.textures as Record<string, unknown>)[secondId] = { ...texture, id: secondId };
const target = twoTextures.scene.nodes['body/root/plain'];
assert.ok(target?.kind === 'cube');
(target.faces.north as { textureId: string | null }).textureId = secondId;
assert.throws(
  () =>
    validateExportTarget(adapt(twoTextures), {
      profileId: 'minecraft.bedrock',
      errorMessage: 'Bedrock parity validation failed.',
    }),
  (error: unknown) =>
    error instanceof ProjectExportError &&
    error.findings.some(
      (finding) => finding.severity === 'error' && finding.message.includes('one UV space'),
    ),
);
const mirroredJava = structuredClone(document) as ProjectDocument;
const javaCube = mirroredJava.scene.nodes['body/root/plain'];
assert.ok(javaCube?.kind === 'cube');
(javaCube as { mirror: boolean }).mirror = true;
assert.throws(
  () =>
    validateExportTarget(
      adaptProjectForExport(mirroredJava, {
        target: 'java_block',
        namespace: 'demo',
        modelPath: 'parity',
      }),
      { profileId: 'minecraft.java_block', errorMessage: 'Java parity validation failed.' },
    ),
  (error: unknown) =>
    error instanceof ProjectExportError &&
    error.findings.some((finding) => finding.path === 'scene.nodes.body/root/plain.mirror'),
);
// #R2-13 on non-compiled input: actor targets enforce the same box-UV rule as
// the compiler instead of silently dropping face state or interpreting mirror.
const actorFindings = (mutate: (cube: Record<string, unknown>) => void) => {
  const doc = structuredClone(document) as ProjectDocument;
  const cube = doc.scene.nodes['body/root/plain'];
  assert.ok(cube?.kind === 'cube' && cube.boxUv);
  mutate(cube as unknown as Record<string, unknown>);
  try {
    validateExportTarget(adapt(doc), {
      profileId: 'minecraft.bedrock',
      errorMessage: 'Bedrock parity validation failed.',
    });
    return [];
  } catch (error) {
    assert.ok(error instanceof ProjectExportError);
    return error.findings.filter((finding) => finding.severity === 'error');
  }
};
const facesOf = (cube: Record<string, unknown>) =>
  cube.faces as Record<string, { enabled: boolean; rotation?: number }>;
assert.ok(
  actorFindings((cube) => {
    facesOf(cube).east = { ...facesOf(cube).east!, enabled: false };
  }).some((finding) => finding.path === 'scene.nodes.body/root/plain.faces.east'),
);
assert.ok(
  actorFindings((cube) => {
    facesOf(cube).up = { ...facesOf(cube).up!, rotation: 90 };
  }).some((finding) => finding.path === 'scene.nodes.body/root/plain.faces.up'),
);
assert.ok(
  actorFindings((cube) => {
    cube.mirror = true;
  }).some((finding) => finding.path === 'scene.nodes.body/root/plain.mirror'),
);

// #R2-14: the export profile is the one pack-format authority.
assert.deepEqual(requiredJavaResourcePackFormat('java_block'), [88, 0]);
assert.equal(requiredJavaResourcePackFormat('geckolib5'), null);

// #1075: actor delivery profiles share one canonical derivation for identifier & path fields
// while keeping target-specific registry fields and exact compile-time return narrowing.
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const sampleBedrockInput = {
  target: 'bedrock',
  namespace: 'demo',
  modelPath: 'fauna/canine/dire_wolf',
} as const;
const sampleGeckoInput = {
  target: 'geckolib5',
  namespace: 'demo',
  modelPath: 'fauna/canine/dire_wolf',
} as const;
const _bedrockNarrow: AssertExact<
  ReturnType<typeof exportProfileForAdapter<typeof sampleBedrockInput>>,
  MinecraftBedrockExportProfile | null
> = true;
const _geckoNarrow: AssertExact<
  ReturnType<typeof exportProfileForAdapter<typeof sampleGeckoInput>>,
  MinecraftJavaGeckoLib5ExportProfile | null
> = true;
const _unionNarrow: AssertExact<
  ReturnType<typeof exportProfileForAdapter<ExportAdapterInput>>,
  ExportFormatProfile | null
> = true;
assert.equal(_bedrockNarrow && _geckoNarrow && _unionNarrow, true);

const bedrockBase = exportCompatibilityFor('bedrock')!.profile;
const geckoBase = exportCompatibilityFor('geckolib5')!.profile;
for (const [namespace, modelPath, expectedIdentifier] of [
  ['demo', 'fauna/canine/dire_wolf', 'geometry.fauna.canine.dire_wolf'],
  ['ashfox_mod', 'boss/ancient_golem/phase-2', 'geometry.boss.ancient_golem.phase-2'],
  ['pack.v2', 'creatures/forest/red_fox_v2', 'geometry.creatures.forest.red_fox_v2'],
] as const) {
  const bedrockProfile = exportProfileForAdapter({ target: 'bedrock', namespace, modelPath });
  const geckoProfile = exportProfileForAdapter({ target: 'geckolib5', namespace, modelPath });
  assert.deepEqual(bedrockProfile, {
    ...bedrockBase,
    namespace,
    modelPath,
    animationPath: modelPath,
    geometryIdentifier: expectedIdentifier,
  });
  assert.deepEqual(geckoProfile, {
    ...geckoBase,
    namespace,
    modelPath,
    animationPath: modelPath,
    geometryIdentifier: expectedIdentifier,
  });
  assert.equal('assetKind' in bedrockProfile, false);
  assert.equal('geometryKind' in geckoProfile, false);
}

// End-to-end emitted artifacts for a multi-segment path (animated so both targets emit animations).
const animatedDoc = structuredClone(document) as ProjectDocument;
const rootBone = Object.values(animatedDoc.scene.nodes).find((node) => node.kind === 'bone');
assert.ok(rootBone);
animatedDoc.animations = {
  idle: {
    id: 'idle',
    name: 'idle',
    durationSeconds: 1,
    fps: 20,
    loop: 'loop',
    channels: {
      sway: {
        id: 'sway',
        targetNodeId: rootBone.id,
        property: 'rotation',
        rotationSpace: 'bone',
        keys: [
          { id: 'k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
          { id: 'k1', timeSeconds: 1, value: [0, 5, 0], interpolation: 'linear' },
        ],
      },
    },
    triggers: {},
  },
};
const multiBedrock = exportMinecraftBedrock(
  adaptProjectForExport(animatedDoc, sampleBedrockInput),
  build,
);
const multiGecko = exportGeckoLib5(adaptProjectForExport(animatedDoc, sampleGeckoInput), build);
assert.deepEqual(multiBedrock.entrypoints, [
  'models/entity/fauna/canine/dire_wolf.geo.json',
  'animations/fauna/canine/dire_wolf.animation.json',
]);
assert.deepEqual(multiGecko.entrypoints, [
  'assets/demo/geckolib/models/entity/fauna/canine/dire_wolf.geo.json',
  'assets/demo/geckolib/animations/entity/fauna/canine/dire_wolf.animation.json',
]);
const multiBedrockGeoFile = multiBedrock.files.find((file) => file.role === 'geometry');
const multiGeckoGeoFile = multiGecko.files.find((file) => file.role === 'geometry');
assert.ok(multiBedrockGeoFile?.kind === 'json' && multiGeckoGeoFile?.kind === 'json');
const multiBedrockGeo = JSON.parse(multiBedrockGeoFile.text);
const multiGeckoGeo = JSON.parse(multiGeckoGeoFile.text);
assert.equal(multiBedrockGeo.format_version, bedrockBase.geometryFormatVersion);
assert.equal(multiGeckoGeo.format_version, geckoBase.geometryFormatVersion);
assert.equal(
  multiBedrockGeo['minecraft:geometry'][0].description.identifier,
  'geometry.fauna.canine.dire_wolf',
);
assert.equal(
  multiGeckoGeo['minecraft:geometry'][0].description.identifier,
  'geometry.fauna.canine.dire_wolf',
);
assert.deepEqual(
  multiBedrockGeo['minecraft:geometry'][0].bones,
  multiGeckoGeo['minecraft:geometry'][0].bones,
);
assert.ok(
  multiBedrock.files.some(
    (file) => file.role === 'texture' && file.path === 'textures/entity/fauna/canine/dire_wolf.png',
  ),
);
assert.ok(
  multiGecko.files.some(
    (file) =>
      file.role === 'texture' &&
      file.path === 'assets/demo/textures/entity/fauna/canine/dire_wolf.png',
  ),
);

// Closed input contract checks for both actor targets.
for (const actorTarget of ['bedrock', 'geckolib5'] as const) {
  for (const extraField of ['animationPath', 'geometryIdentifier'] as const) {
    assert.throws(
      () =>
        adaptProjectForExport(document, {
          target: actorTarget,
          namespace: 'demo',
          modelPath: 'fauna/canine/dire_wolf',
          [extraField]: 'override',
        } as unknown as ExportAdapterInput),
      (error: unknown) =>
        error instanceof ExportAdapterInputError && error.path === `exportAdapter.${extraField}`,
    );
  }
  for (const badPath of [
    '/fauna/dire_wolf',
    'fauna/dire_wolf/',
    'fauna/../dire_wolf',
    'fauna/dire_wolf.json',
  ]) {
    assert.throws(
      () =>
        adaptProjectForExport(document, {
          target: actorTarget,
          namespace: 'demo',
          modelPath: badPath,
        }),
      (error: unknown) =>
        error instanceof ExportAdapterInputError && error.path === 'exportAdapter.modelPath',
    );
  }
}
assert.throws(
  () => Reflect.apply(exportProfileForAdapter, null, [sampleBedrockInput, 'extra']),
  /exactly one closed input/u,
);

console.log(
  'Minecraft actor targets: exact box UV, baked mirror, single texture space, visible bounds ok',
);
