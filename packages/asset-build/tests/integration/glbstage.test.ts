'use strict';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeGlbContainer, parseGlbContainer } from '@ashfox/engine-core';
import {
  compactBufferViews,
  encodeGlb,
  parseGlb,
} from '../../../../packages/asset-build/src/packs/game/glbCodec';
import { defaultGlbStageTransform } from '../../../../packages/asset-build/src/packs/game/glbStage';
import { encodePackPng } from '../../../../packages/asset-build/src/packs/game/raster';
import { makeGlb, validateAllGlbs } from './support/worldatlas';

const solidPng = (w: number, h: number, rgba: readonly [number, number, number, number]) =>
  encodePackPng(
    w,
    h,
    Uint8Array.from({ length: w * h * 4 }, (_, i) => rgba[i % 4]!),
  );
const unitUvs = [0, 0, 1, 0, 1, 1, 0, 1];
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const testBorrowedBinView = (glbBytes: Uint8Array): void => {
  const parsed = parseGlbContainer(glbBytes);
  assert.ok(parsed);
  assert.equal(parsed.binChunk.buffer, glbBytes.buffer, 'parseGlbContainer must borrow BIN view');
  assert.equal(parsed.binChunk instanceof Buffer, false);

  const padded = Buffer.alloc(glbBytes.byteLength + 16);
  padded.set(glbBytes, 8);
  const parsedBuf = parseGlbContainer(padded.subarray(8, 8 + glbBytes.byteLength));
  assert.ok(parsedBuf);
  assert.equal(parsedBuf.binChunk.buffer, padded.buffer, 'borrowed view works on Buffer slices');
  assert.equal(
    parsedBuf.binChunk instanceof Buffer,
    false,
    'borrowed view must be pure Uint8Array',
  );
  assert.equal(Buffer.compare(parsedBuf.binChunk, parsed.binChunk), 0);
};

const main = async (): Promise<void> => {
  const texA = solidPng(16, 16, [210, 60, 40, 255]);
  const texB = solidPng(16, 16, [40, 170, 210, 255]);
  const alphaPng = solidPng(16, 16, [80, 200, 90, 128]);
  const noImgGlb = encodeGlbContainer(
    { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{}] },
    new Uint8Array(0),
  );
  const propA = makeGlb([{ basePng: texA, uvs: unitUvs }]);
  const propB = makeGlb([
    { basePng: texB, uvs: unitUvs },
    { basePng: alphaPng, uvs: unitUvs, sharePrevUv: true },
  ]);
  const charGlb = makeGlb([{ basePng: alphaPng, uvs: unitUvs }]);

  testBorrowedBinView(propA);

  // Single-file no-op preserves input array identity.
  const singleInputs = [{ path: 'models/only/only.glb', bytes: propA }];
  const singleRes = defaultGlbStageTransform(
    singleInputs,
    new Set(['models/only/only.glb']),
    true,
    true,
  );
  assert.equal(singleRes.files, singleInputs);
  assert.equal(singleRes.sharedTextures.length, 0);

  // Mixed atlas + texture dedup: immutability, determinism, canonical compaction, valid GLBs.
  const inputs = [
    { path: 'models/noimg/noimg.glb', bytes: noImgGlb },
    { path: 'models/propA/propA.glb', bytes: propA },
    { path: 'models/propB/propB.glb', bytes: propB },
    { path: 'models/char/char.glb', bytes: charGlb },
  ];
  const propPaths = new Set([
    'models/noimg/noimg.glb',
    'models/propA/propA.glb',
    'models/propB/propB.glb',
  ]);
  const snapshots = inputs.map((f) => new Uint8Array(f.bytes));
  const first = defaultGlbStageTransform(inputs, propPaths, true, true);
  const second = defaultGlbStageTransform(inputs, propPaths, true, true);

  assert.equal(first.files[0], inputs[0]);
  inputs.forEach((f, idx) =>
    assert.equal(Buffer.compare(f.bytes, snapshots[idx]!), 0, `source mutated: ${f.path}`),
  );
  assert.ok(first.sharedTextures.some((t) => t.path === 'shared/world_props_atlas.png'));
  assert.ok(first.sharedTextures.some((t) => /^textures\/[a-f0-9]{12}\.png$/.test(t.path)));
  assert.deepEqual(
    first.files.map((f) => [f.path, digest(f.bytes)]),
    second.files.map((f) => [f.path, digest(f.bytes)]),
  );
  assert.deepEqual(
    first.sharedTextures.map((f) => [f.path, digest(f.bytes)]),
    second.sharedTextures.map((f) => [f.path, digest(f.bytes)]),
  );
  await validateAllGlbs([...first.files, ...first.sharedTextures]);

  for (const idx of [1, 2, 3]) {
    const outBytes = first.files[idx]!.bytes;
    const reparsed = parseGlb(outBytes)!;
    const recompacted = encodeGlb(
      reparsed.gltf,
      compactBufferViews(reparsed.gltf, reparsed.binChunk),
    );
    assert.equal(
      Buffer.compare(outBytes, recompacted),
      0,
      `non-canonical compaction for ${first.files[idx]!.path}`,
    );
  }
  console.log('game pack GLB stage zero-copy & single-compaction tests ok');
};

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
