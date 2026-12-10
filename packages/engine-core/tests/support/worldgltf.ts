import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { GltfMaterial } from '../../src/export/targets/gltf/contract';
import type { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';

// Shared by the world glTF bundle units (worldgltf, worldgltf2): validator and chunk checks.
export const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: {
      externalResourceFunction: (uri: string) => Promise<Uint8Array>;
    },
  ) => Promise<{
    issues: {
      numErrors: number;
      numWarnings: number;
      messages: { code: string }[];
    };
  }>;
};

export const parseGlbJson = (glb: Uint8Array) => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  return JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, dv.getUint32(12, true)).toString('utf8'),
  );
};

export type Bundle = ReturnType<typeof buildWorldGltfBundle>;

export const validateChunk = async (bundle: Bundle, chunk: Bundle['chunks'][number]) => {
  const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
  const rep = await validator.validateBytes(chunk.glbBytes, {
    externalResourceFunction: async (uri) => files.get(`chunks/${uri}`) ?? new Uint8Array(),
  });
  const doc = parseGlbJson(chunk.glbBytes) as {
    images: { name?: string; uri?: string; bufferView?: number }[];
    materials: GltfMaterial[];
    extensionsRequired: string[];
    samplers: {
      magFilter: number;
      minFilter: number;
      wrapS: number;
      wrapT: number;
    }[];
  };
  assert.ok(doc.extensionsRequired.includes('KHR_texture_transform'));
  const terrain = doc.materials.find((material) => material.extras?.ashfoxTerrainArray);
  assert.ok(terrain);
  for (const texture of [
    terrain.pbrMetallicRoughness.baseColorTexture,
    terrain.pbrMetallicRoughness.metallicRoughnessTexture,
  ]) {
    const transform = texture?.extensions?.KHR_texture_transform;
    assert.deepEqual(transform?.scale, [0, 0], 'ordinary glTF viewers must not draw the sheet');
    assert.ok(transform?.offset?.every((value) => value > 0 && value < 1));
  }
  const hasScatter = doc.materials.some((m) => m.name === 'world_scatter');
  const expectedUris = bundle.textures
    .map((t) => t.path.replace(/^chunks\//u, ''))
    .filter((uri) => hasScatter || uri !== 'textures/terrain_normal.png');
  const n = expectedUris.length;
  assert.deepEqual(
    doc.images.slice(0, n).map((i) => [i.uri, i.bufferView]),
    expectedUris.map((uri) => [uri, undefined]),
  );
  const extra = doc.images.slice(n);
  assert.ok(extra.every((i) => i.name === 'water_ripple_normal' && i.bufferView !== undefined));
  assert.deepEqual(doc.samplers, [
    { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9728, minFilter: 9986, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 },
    ...(extra.length > 0 ? [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }] : []),
  ]);
  const codes = rep.issues.messages.map((m) => m.code);
  assert.ok(!codes.includes('IO_ERROR') && !codes.includes('IMAGE_NPOT_DIMENSIONS'), `${codes}`);
  return rep;
};

export const sha256 = (d: Uint8Array | string) =>
  crypto.createHash('sha256').update(d).digest('hex');
