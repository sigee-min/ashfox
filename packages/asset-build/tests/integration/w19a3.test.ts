import assert from 'node:assert/strict';
import { compileWorld, parseWorldSource } from '@ashfox/engine-core';
import { resolveWorldStructures } from '../../../engine-core/src/compiler/directory/world';
import {
  createPresetLookResolver,
  resolveLook,
} from '../../../engine-core/src/compiler/look/resolve';
import { resolveWorldAmbience } from '../../../engine-core/src/compiler/world/ambienceDesign';
import { resolveWorldAmbient } from '../../../engine-core/src/compiler/world/ambientDesign';
import { resolveWorldWaterModule } from '../../../engine-core/src/compiler/world/waterLibrary';
import { testCameraResolver } from '../../../engine-core/tests/support/camera';
import {
  testBridgeProfiles,
  testStampKits,
  testStructureCatalog,
  testSurfaces,
} from '../../../engine-core/tests/support/look';
import {
  parallelVale,
  readWorldSource,
  WORLD_ENTRY,
} from '../../../engine-core/tests/support/parallelVale';
import { testPropModels } from '../../../engine-core/tests/support/propbundle';
import {
  packWorldBuffer,
  unpackWorldFromBuffer,
  type WorldSharedLayout,
} from '../../src/node/worldShared';

const withMeta = (
  baseBuffer: ArrayBuffer,
  baseLayout: WorldSharedLayout,
  metaJson: string,
): { readonly buffer: ArrayBuffer; readonly layout: WorldSharedLayout } => {
  const bytes = new TextEncoder().encode(metaJson);
  const buffer = new ArrayBuffer(baseLayout.metaOffset + bytes.byteLength);
  const dst = new Uint8Array(buffer);
  dst.set(new Uint8Array(baseBuffer, 0, baseLayout.metaOffset));
  dst.set(bytes, baseLayout.metaOffset);
  return { buffer, layout: { ...baseLayout, metaLength: bytes.byteLength } };
};

const mutateMeta = (
  baseMeta: Record<string, unknown>,
  fn: (copy: Record<string, unknown>) => unknown,
): string => {
  const copy = structuredClone(baseMeta);
  const out = fn(copy);
  return JSON.stringify(out === undefined ? copy : out);
};

const unit = parseWorldSource(parallelVale(true), WORLD_ENTRY);
const resolved = resolveWorldStructures(testStructureCatalog, unit, WORLD_ENTRY, readWorldSource);
const product = compileWorld(unit, {
  look: resolveLook(unit.look, WORLD_ENTRY, readWorldSource).look,
  civilProfiles: testBridgeProfiles,
  stampKits: testStampKits,
  surfaces: testSurfaces,
  cameraResolver: testCameraResolver(),
  ambient: resolveWorldAmbient(WORLD_ENTRY, readWorldSource).ambient,
  water: resolveWorldWaterModule(WORLD_ENTRY, readWorldSource).water,
  ambience: resolveWorldAmbience(WORLD_ENTRY, readWorldSource).ambience,
  structures: resolved.structures,
  trees: resolved.trees,
  models: testPropModels(),
  resolvePreset: createPresetLookResolver(WORLD_ENTRY, readWorldSource),
  file: WORLD_ENTRY,
});

const packed = packWorldBuffer(product, false);
assert.ok(packed.buffer instanceof ArrayBuffer);
const baseMeta = JSON.parse(
  new TextDecoder().decode(
    new Uint8Array(packed.buffer, packed.layout.metaOffset, packed.layout.metaLength),
  ),
) as Record<string, unknown>;

const firstStructureId = Object.keys(baseMeta.structures as Record<string, unknown>)[0]!;
const badCases: readonly (readonly [string, string, RegExp | typeof SyntaxError])[] = [
  ['malformed JSON', '{bad json', SyntaxError],
  ['null root', 'null', /Invalid world buffer metadata/u],
  ['array root', '[]', /Invalid world buffer metadata/u],
  [
    'missing required key',
    mutateMeta(baseMeta, (m) => {
      delete m.landUse;
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'unknown top-level key',
    mutateMeta(baseMeta, (m) => {
      m.extraField = 1;
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'wrong kind',
    mutateMeta(baseMeta, (m) => {
      m.kind = 'model';
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'wrong source kind',
    mutateMeta(baseMeta, (m) => {
      (m.source as Record<string, unknown>).kind = 'model';
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'invalid heightfield count',
    mutateMeta(baseMeta, (m) => {
      (m.heightfield as Record<string, unknown>).chunksPerAxis = -1;
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'wrong nested curbProfile value',
    mutateMeta(baseMeta, (m) => {
      (m.curbProfile as { cells: Record<string, unknown> }).cells['0'] = 'bad';
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'unpaired structure grid and emissiveAliases',
    mutateMeta(baseMeta, (m) => {
      const ref = (m.structures as Record<string, Record<string, unknown>>)[firstStructureId]!;
      delete ref.emissiveAliases;
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'misaligned structure voxel slice',
    mutateMeta(baseMeta, (m) => {
      const ref = (m.structures as Record<string, { grid: { voxels: { offset: number } } }>)[
        firstStructureId
      ]!;
      ref.grid.voxels.offset = 1;
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'out-of-bounds structure voxel slice',
    mutateMeta(baseMeta, (m) => {
      const ref = (m.structures as Record<string, { grid: { voxels: { length: number } } }>)[
        firstStructureId
      ]!;
      ref.grid.voxels.length = packed.buffer.byteLength;
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'wrong model textureDensity',
    mutateMeta(baseMeta, (m) => {
      const [, model] = (m.models as [string, Record<string, unknown>][])[0]!;
      model.textureDensity = 8;
    }),
    /Invalid world buffer metadata/u,
  ],
  [
    'out-of-bounds model PBR slice',
    mutateMeta(baseMeta, (m) => {
      const [, model] = (m.models as [string, { textures: Record<string, unknown> }][])[0]!;
      const tex = Object.values(model.textures)[0] as {
        pbr: { normal: { rgba: { offset: number; length: number } } };
      };
      tex.pbr.normal.rgba.offset = packed.buffer.byteLength + 16;
    }),
    /Invalid world buffer metadata/u,
  ],
];

for (const [label, json, expected] of badCases) {
  const key = `w19a3-bad-${label}`;
  const corrupt = withMeta(packed.buffer, packed.layout, json);
  assert.throws(() => unpackWorldFromBuffer(key, corrupt.buffer, corrupt.layout), expected, label);
  // Corrupt entry must not cache partial state for the same world key.
  const valid = unpackWorldFromBuffer(key, packed.buffer, packed.layout);
  assert.equal(valid.id, product.id, `${label} recovery`);
  assert.equal(unpackWorldFromBuffer(key, packed.buffer, packed.layout), valid, `${label} warm`);
}

console.log(`w19a3 world scalar metadata decoder tests ok (${badCases.length} negative cases)`);
