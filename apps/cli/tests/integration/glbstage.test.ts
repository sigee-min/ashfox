'use strict';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { mock } from 'node:test';
import zlib from 'node:zlib';
import { zlibSync } from 'fflate';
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
      // Pin fixture bytes to the locked JS codec rather than the host zlib version.
      ck('IDAT', Buffer.from(zlibSync(raw))),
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

// Ordered artifact paths and SHA-256 digests captured by running these fixtures on
// 90195399d0c34729718210c0c04474a8a21f4d70, before deferred GLB compaction.
// Includes unchanged files and every generated texture, not just GLB payloads.
const baselineDigests = {
  atlasOnly: {
    files: [
      'models/noimg/noimg.glb bca9c0e48e67c5b055c9b2de2775c3d1317978fbf8ca4a70a19fa37d8bac81a0',
      'models/ext/ext.glb 77a4277e6a773ed7c99288251d6bbd263268de667c1c0ea5f7e19d787ed98d78',
      'models/propA/propA.glb 722e5d46aaff8288a4771cf2750c5bfe4cabd7e3d73afd7e218cf3ee8f348b27',
      'models/propB/propB.glb a701d57ea7204481ecb10da889773970c173a2dad231e0cd693d7f65ceea556d',
      'models/char/char.glb 27fd5c6d986a1198622941fb7c5f0b2a0c119d0d322642aac03dd045fa8f1694',
      'shared/ext.png b2ac9647946d0b7e39ae6b40d32ca593c5a4024075c2e851d00d6330c20bfaa9',
    ],
    sharedTextures: [
      'shared/world_props_atlas.png c72dc00a3883f8a84690a3091661be5a58efa56a8762f9259071243e180e0fc2',
    ],
  },
  dedupOnly: {
    files: [
      'models/noimg/noimg.glb bca9c0e48e67c5b055c9b2de2775c3d1317978fbf8ca4a70a19fa37d8bac81a0',
      'models/ext/ext.glb 77a4277e6a773ed7c99288251d6bbd263268de667c1c0ea5f7e19d787ed98d78',
      'models/propA/propA.glb fd452a80d05feb2df1d94bfad239145aa428064b99af00a374f100a37b7232e2',
      'models/propB/propB.glb 07b158e1d33636101d1106ce4246b8171900a453be524353125d093965d211fc',
      'models/char/char.glb 1b745ce924b9e882a61620e7a28b0b4546aec0133f02e5f439311a8aaec5b792',
      'shared/ext.png b2ac9647946d0b7e39ae6b40d32ca593c5a4024075c2e851d00d6330c20bfaa9',
    ],
    sharedTextures: [
      'textures/50b17ed8f8af.png 50b17ed8f8af5c62d07788435dd1b691ca8344e200e6a1f42690c2a11866f4db',
      'textures/bb33f4622fc6.png bb33f4622fc66d77f05a5b54d222dd37f5aaf61c3ee39ae20cc659a16fc641c4',
      'textures/f80c2e6f5d5d.png f80c2e6f5d5d183df4618ebb4e56f8476c7a60b3dc2b13314536768f424924ed',
    ],
  },
  mixed: {
    files: [
      'models/noimg/noimg.glb bca9c0e48e67c5b055c9b2de2775c3d1317978fbf8ca4a70a19fa37d8bac81a0',
      'models/ext/ext.glb 77a4277e6a773ed7c99288251d6bbd263268de667c1c0ea5f7e19d787ed98d78',
      'models/propA/propA.glb 722e5d46aaff8288a4771cf2750c5bfe4cabd7e3d73afd7e218cf3ee8f348b27',
      'models/propB/propB.glb 792220d0cf94ca93d2f8fb5b0a3e8328678b92f98f08697f3f345af70bebecb1',
      'models/char/char.glb 1b745ce924b9e882a61620e7a28b0b4546aec0133f02e5f439311a8aaec5b792',
      'shared/ext.png b2ac9647946d0b7e39ae6b40d32ca593c5a4024075c2e851d00d6330c20bfaa9',
    ],
    sharedTextures: [
      'shared/world_props_atlas.png c72dc00a3883f8a84690a3091661be5a58efa56a8762f9259071243e180e0fc2',
      'textures/50b17ed8f8af.png 50b17ed8f8af5c62d07788435dd1b691ca8344e200e6a1f42690c2a11866f4db',
    ],
  },
  noOp: {
    files: [
      'models/n0/n0.glb bca9c0e48e67c5b055c9b2de2775c3d1317978fbf8ca4a70a19fa37d8bac81a0',
      'models/n1/n1.glb bca9c0e48e67c5b055c9b2de2775c3d1317978fbf8ca4a70a19fa37d8bac81a0',
    ],
    sharedTextures: [],
  },
  singleNoOp: {
    files: [
      'models/only/only.glb fad3e470b6b4fe932d8f8048c48c2ca777bd919050c6550c0cf51af46fd27980',
      'meta/info.json 44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
    ],
    sharedTextures: [],
  },
};

const artifactDigests = (result: ReturnType<typeof defaultGlbStageTransform>) => {
  const digestFiles = (files: typeof result.files) =>
    files.map((file) => `${file.path} ${createHash('sha256').update(file.bytes).digest('hex')}`);
  return {
    files: digestFiles(result.files),
    sharedTextures: digestFiles(result.sharedTextures),
  };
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
    assert.deepEqual(artifactDigests(stageRes), baselineDigests.singleNoOp);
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
    assert.deepEqual(artifactDigests(atlasRes), baselineDigests.singleNoOp);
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
    assert.deepEqual(artifactDigests(res), baselineDigests.noOp);
    assert.equal(counts.compact(), 0, 'no-image pack must not compact');
    assert.equal(counts.encode(), 0, 'no-image pack must not encode');
  });
  assert.equal(Buffer.compare(singlePropGlb, singleSnap), 0);
};

const buildMixedPackFixture = () => {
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
  const propPaths = new Set([
    'models/noimg/noimg.glb',
    'models/propA/propA.glb',
    'models/propB/propB.glb',
  ]);

  return { inputs, propPaths };
};

const testAtlasAndDedupOnly = async ({
  inputs,
  propPaths,
}: ReturnType<typeof buildMixedPackFixture>): Promise<void> => {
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
  assert.deepEqual(artifactDigests(atlasRes), baselineDigests.atlasOnly);

  const dedupRes = withCodecSpies((counts) => {
    const res = defaultGlbStageTransform(inputs, propPaths, true, false);
    assert.equal(counts.compact(), 3, 'one compaction per deduped GLB');
    assert.equal(counts.encode(), 3, 'one encode per deduped GLB');
    return res;
  });
  await validateArtifacts([...dedupRes.files, ...dedupRes.sharedTextures]);
  assert.deepEqual(artifactDigests(dedupRes), baselineDigests.dedupOnly);
};

const testMixedPackSingleCompactionAndParity = async (): Promise<void> => {
  const fixture = buildMixedPackFixture();
  const { inputs, propPaths } = fixture;
  const snapshots = inputs.map((f) => new Uint8Array(f.bytes));
  const assertInputsUnchanged = () => {
    inputs.forEach((f, idx) =>
      assert.equal(
        Buffer.compare(f.bytes, snapshots[idx]!),
        0,
        `source bytes mutated for ${f.path}`,
      ),
    );
  };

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
  assertInputsUnchanged();
  assert.ok(first.sharedTextures.some((t) => t.path === 'shared/world_props_atlas.png'));
  assert.ok(first.sharedTextures.some((t) => /^textures\/[a-f0-9]{12}\.png$/.test(t.path)));
  await validateArtifacts([...first.files, ...first.sharedTextures]);

  // Compare the complete result to the pre-change two-pass implementation.
  assert.deepEqual(artifactDigests(first), baselineDigests.mixed);
  const second = defaultGlbStageTransform(inputs, propPaths, true, true);
  assert.deepEqual(artifactDigests(second), baselineDigests.mixed);

  // Compaction of each rewritten GLB remains canonical.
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

  await testAtlasAndDedupOnly(fixture);
  assertInputsUnchanged();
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
