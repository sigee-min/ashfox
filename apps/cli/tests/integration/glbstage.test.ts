'use strict';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mock } from 'node:test';
import zlib from 'node:zlib';
import { packSharedWorldPropAtlas } from '@ashfox/asset-build';
import { encodeGlbContainer, parseGlbContainer } from '@ashfox/engine-core';

const validator = require('gltf-validator');
const glbCodec =
  require('../../../../packages/asset-build/src/packs/game/glbCodec') as typeof import('../../../../packages/asset-build/src/packs/game/glbCodec');
const { defaultGlbStageTransform } =
  require('../../../../packages/asset-build/src/packs/game/glbStage') as typeof import('../../../../packages/asset-build/src/packs/game/glbStage');

const makePng = (
  w: number,
  h: number,
  rgba: readonly [number, number, number, number],
): Uint8Array => {
  const ck = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * (w * 4 + 1);
    for (let x = 0; x < w; x += 1) {
      raw.set(rgba, row + 1 + x * 4);
    }
  }
  const ihdr = Buffer.from([0, 0, 0, w, 0, 0, 0, h, 8, 6, 0, 0, 0]);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      ck('IHDR', ihdr),
      ck('IDAT', zlib.deflateSync(raw)),
      ck('IEND', Buffer.alloc(0)),
    ]),
  );
};

interface MatSpec {
  readonly png?: Uint8Array;
  readonly externalUri?: string;
  readonly alphaMode?: 'OPAQUE' | 'BLEND';
  readonly sharePrevUv?: boolean;
}

const buildGlb = (mats: readonly MatSpec[]): Uint8Array => {
  const chunks: Uint8Array[] = [];
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const images: Record<string, unknown>[] = [];
  const textures: Record<string, unknown>[] = [];
  const materials: Record<string, unknown>[] = [];
  const primitives: Record<string, unknown>[] = [];
  let cursor = 0;

  const pushView = (bytes: Uint8Array, target?: number): number => {
    const pad = (4 - (cursor % 4)) % 4;
    if (pad) {
      chunks.push(new Uint8Array(pad));
      cursor += pad;
    }
    const idx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: cursor,
      byteLength: bytes.byteLength,
      ...(target ? { target } : {}),
    });
    chunks.push(bytes);
    cursor += bytes.byteLength;
    return idx;
  };

  const posBytes = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]).buffer);
  const idxBytes = new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer);
  const posBv = pushView(posBytes, 34962);
  const idxBv = pushView(idxBytes, 34963);
  accessors.push(
    {
      bufferView: posBv,
      componentType: 5126,
      count: 4,
      type: 'VEC3',
      min: [0, 0, 0],
      max: [1, 1, 0],
    },
    { bufferView: idxBv, componentType: 5123, count: 6, type: 'SCALAR', min: [0], max: [3] },
  );

  let lastUvAcc = -1;
  for (const spec of mats) {
    let uvAcc = lastUvAcc;
    if (!spec.sharePrevUv || lastUvAcc < 0) {
      const uvBytes = new Uint8Array(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]).buffer);
      const uvBv = pushView(uvBytes, 34962);
      uvAcc = accessors.length;
      accessors.push({
        bufferView: uvBv,
        componentType: 5126,
        count: 4,
        type: 'VEC2',
        min: [0, 0],
        max: [1, 1],
      });
      lastUvAcc = uvAcc;
    }
    const matIdx = materials.length;
    const pbr: Record<string, unknown> = { metallicFactor: 0, roughnessFactor: 1 };
    if (spec.png || spec.externalUri) {
      const imgIdx = images.length;
      images.push(
        spec.png
          ? { bufferView: pushView(spec.png), mimeType: 'image/png' }
          : { uri: spec.externalUri, mimeType: 'image/png' },
      );
      const texIdx = textures.length;
      textures.push({ source: imgIdx, sampler: 0 });
      pbr.baseColorTexture = { index: texIdx };
    }
    materials.push({
      pbrMetallicRoughness: pbr,
      ...(spec.alphaMode ? { alphaMode: spec.alphaMode } : {}),
    });
    primitives.push({
      attributes: { POSITION: 0, TEXCOORD_0: uvAcc },
      indices: 1,
      material: matIdx,
    });
  }

  const bin = new Uint8Array(cursor);
  let pos = 0;
  for (const chunk of chunks) {
    bin.set(chunk, pos);
    pos += chunk.byteLength;
  }
  const gltf: Record<string, unknown> = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives }],
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: bin.byteLength }],
    ...(images.length
      ? {
          images,
          textures,
          samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }],
        }
      : {}),
  };
  return encodeGlbContainer(gltf, bin);
};

const validateArtifacts = async (
  files: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): Promise<void> => {
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  for (const file of files) {
    if (!file.path.endsWith('.glb')) continue;
    const base = path.posix.dirname(file.path);
    const res = await validator.validateBytes(file.bytes, {
      externalResourceFunction: async (uri: string) =>
        byPath.get(path.posix.normalize(path.posix.join(base, uri)))!,
    });
    assert.equal(
      res.issues.numErrors + res.issues.numWarnings,
      0,
      `${file.path}: ${JSON.stringify(res.issues)}`,
    );
  }
};

const withCodecSpies = <T>(
  run: (counts: {
    readonly parse: () => number;
    readonly compact: () => number;
    readonly encode: () => number;
  }) => T,
): T => {
  const parseSpy = mock.fn(glbCodec.parseGlb);
  const compactSpy = mock.fn(glbCodec.compactBufferViews);
  const encodeSpy = mock.fn(glbCodec.encodeGlb);
  const parseMock = mock.getter(glbCodec, 'parseGlb', () => parseSpy);
  const compactMock = mock.getter(glbCodec, 'compactBufferViews', () => compactSpy);
  const encodeMock = mock.getter(glbCodec, 'encodeGlb', () => encodeSpy);
  try {
    return run({
      parse: () => parseSpy.mock.callCount(),
      compact: () => compactSpy.mock.callCount(),
      encode: () => encodeSpy.mock.callCount(),
    });
  } finally {
    parseMock.mock.restore();
    compactMock.mock.restore();
    encodeMock.mock.restore();
  }
};

const testBorrowedBinView = (glbBytes: Uint8Array): void => {
  const parsed = parseGlbContainer(glbBytes);
  assert.ok(parsed);
  assert.equal(parsed.binChunk.buffer, glbBytes.buffer, 'parseGlbContainer must borrow BIN view');
  assert.equal(parsed.binChunk instanceof Buffer, false);

  const padded = Buffer.alloc(glbBytes.byteLength + 16);
  padded.set(glbBytes, 8);
  const sliceBuf = padded.subarray(8, 8 + glbBytes.byteLength);
  const parsedBuf = parseGlbContainer(sliceBuf);
  assert.ok(parsedBuf);
  assert.equal(parsedBuf.binChunk.buffer, padded.buffer, 'borrowed view works on Buffer slices');
  assert.equal(
    parsedBuf.binChunk instanceof Buffer,
    false,
    'borrowed view must be pure Uint8Array',
  );
  assert.equal(Buffer.compare(parsedBuf.binChunk, parsed.binChunk), 0);
};

const testNoOpBoundaries = (noImgGlb: Uint8Array, singlePropGlb: Uint8Array): void => {
  const singleSnap = new Uint8Array(singlePropGlb);
  const singleInputs = [
    { path: 'models/only/only.glb', bytes: singlePropGlb },
    { path: 'meta/info.json', bytes: new Uint8Array([123, 125]) },
  ];
  withCodecSpies((counts) => {
    const stageRes = defaultGlbStageTransform(
      singleInputs,
      new Set(['models/only/only.glb']),
      true,
      true,
    );
    assert.equal(stageRes.files, singleInputs);
    assert.equal(stageRes.sharedTextures.length, 0);
    assert.equal(counts.parse(), 0, 'single-file stage must not parse GLB');
    assert.equal(counts.compact(), 0);
    assert.equal(counts.encode(), 0);
  });

  withCodecSpies((counts) => {
    const atlasRes = packSharedWorldPropAtlas(singleInputs, {
      propPaths: new Set(['models/only/only.glb']),
    });
    assert.equal(atlasRes.files, singleInputs);
    assert.equal(atlasRes.stats.propsPacked, 0);
    assert.equal(counts.parse(), 0, 'single-prop atlas wrapper must not parse GLB');
    assert.equal(counts.compact(), 0);
    assert.equal(counts.encode(), 0);
  });

  const noImgInputs = [
    { path: 'models/n0/n0.glb', bytes: noImgGlb },
    { path: 'models/n1/n1.glb', bytes: new Uint8Array(noImgGlb) },
  ];
  withCodecSpies((counts) => {
    const res = defaultGlbStageTransform(
      noImgInputs,
      new Set(['models/n0/n0.glb', 'models/n1/n1.glb']),
      true,
      true,
    );
    assert.equal(res.files, noImgInputs, 'unchanged pack preserves input files array');
    assert.equal(res.sharedTextures.length, 0);
    assert.equal(counts.compact(), 0, 'no-image pack must not compact');
    assert.equal(counts.encode(), 0, 'no-image pack must not encode');
  });
  assert.equal(Buffer.compare(singlePropGlb, singleSnap), 0);
};

const testMixedPackSingleCompactionAndParity = async (): Promise<void> => {
  const texA = makePng(16, 16, [210, 60, 40, 255]);
  const texB = makePng(16, 16, [40, 170, 210, 255]);
  const alphaPng = makePng(16, 16, [80, 200, 90, 128]);
  const extPng = makePng(8, 8, [90, 90, 90, 255]);

  const noImgGlb = buildGlb([{}]);
  const unchangedExtGlb = buildGlb([{ externalUri: '../../shared/ext.png' }]);
  const atlasOnlyGlb = buildGlb([{ png: texA }]);
  const atlasAndDedupGlb = buildGlb([
    { png: texB },
    { png: alphaPng, alphaMode: 'BLEND', sharePrevUv: true },
  ]);
  const dedupOnlyGlb = buildGlb([{ png: alphaPng, alphaMode: 'BLEND' }]);

  const inputs = [
    { path: 'models/noimg/noimg.glb', bytes: noImgGlb },
    { path: 'models/ext/ext.glb', bytes: unchangedExtGlb },
    { path: 'models/propA/propA.glb', bytes: atlasOnlyGlb },
    { path: 'models/propB/propB.glb', bytes: atlasAndDedupGlb },
    { path: 'models/char/char.glb', bytes: dedupOnlyGlb },
    { path: 'shared/ext.png', bytes: extPng },
  ];
  const snapshots = inputs.map((f) => new Uint8Array(f.bytes));
  const propPaths = new Set([
    'models/noimg/noimg.glb',
    'models/propA/propA.glb',
    'models/propB/propB.glb',
  ]);

  const first = withCodecSpies((counts) => {
    const res = defaultGlbStageTransform(inputs, propPaths, true, true);
    assert.equal(
      counts.compact(),
      3,
      'at most one compaction per modified GLB (atlas+dedup included)',
    );
    assert.equal(counts.encode(), 3, 'at most one encode per modified GLB');
    return res;
  });

  // Unchanged artifacts keep exact object identity; all source bytes remain immutable.
  assert.equal(first.files[0], inputs[0]);
  assert.equal(first.files[1], inputs[1]);
  assert.equal(first.files[5], inputs[5]);
  inputs.forEach((f, idx) =>
    assert.equal(Buffer.compare(f.bytes, snapshots[idx]!), 0, `source bytes mutated for ${f.path}`),
  );
  assert.ok(first.sharedTextures.some((t) => t.path === 'shared/world_props_atlas.png'));
  assert.ok(first.sharedTextures.some((t) => /^textures\/[a-f0-9]{12}\.png$/.test(t.path)));
  await validateArtifacts([...first.files, ...first.sharedTextures]);

  // Determinism & canonical single-compaction parity: re-running and re-compacting match byte-for-byte.
  const second = defaultGlbStageTransform(inputs, propPaths, true, true);
  assert.equal(first.files.length, second.files.length);
  first.files.forEach((f, idx) =>
    assert.equal(Buffer.compare(f.bytes, second.files[idx]!.bytes), 0, `parity mismatch ${f.path}`),
  );
  for (const idx of [2, 3, 4]) {
    const outBytes = first.files[idx]!.bytes;
    const reparsed = glbCodec.parseGlb(outBytes)!;
    const recompacted = glbCodec.encodeGlb(
      reparsed.gltf,
      glbCodec.compactBufferViews(reparsed.gltf, reparsed.binChunk),
    );
    assert.equal(
      Buffer.compare(outBytes, recompacted),
      0,
      `non-canonical compaction for ${first.files[idx]!.path}`,
    );
  }

  // Standalone packSharedWorldPropAtlas skips non-prop GLBs and compacts each rewritten prop once.
  const atlasRes = withCodecSpies((counts) => {
    const res = packSharedWorldPropAtlas(inputs, { propPaths });
    assert.equal(counts.parse(), 3, 'skip non-prop GLBs when propPaths is provided');
    assert.equal(counts.compact(), 2, 'one compaction per atlased prop');
    assert.equal(counts.encode(), 2, 'one encode per atlased prop');
    return res;
  });
  assert.equal(atlasRes.files[0], inputs[0]);
  assert.equal(atlasRes.files[4], inputs[4]);
  await validateArtifacts([...atlasRes.files, ...atlasRes.sharedTextures]);
};

const main = async (): Promise<void> => {
  const noImgGlb = buildGlb([{}]);
  const singlePropGlb = buildGlb([{ png: makePng(8, 8, [100, 120, 140, 255]) }]);
  testBorrowedBinView(singlePropGlb);
  testNoOpBoundaries(noImgGlb, singlePropGlb);
  await testMixedPackSingleCompactionAndParity();
  console.log('game pack GLB stage zero-copy & single-compaction tests ok');
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
