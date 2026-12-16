import { unzipSync } from 'fflate';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { buildEntryRecord } = require('./build/catalog.js');
const { collectWorldPackage } = require(path.join(repoRoot, 'scripts/landing/build/compile.js'));
const { worldChunkFile } = require(
  path.join(repoRoot, 'packages/library/sdk/spec/worldManifest.ts'),
);

const makeMinimalGlb = (triangles) => {
  const doc = {
    asset: { version: '2.0' },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ count: triangles * 3, type: 'VEC3', componentType: 5126 }],
  };
  const raw = Buffer.from(JSON.stringify(doc), 'utf8');
  const pad = (4 - (raw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([raw, Buffer.alloc(pad, 0x20)]);
  const totalLength = 12 + 8 + jsonChunk.length;
  const header = Buffer.alloc(20);
  header.write('glTF', 0, 'ascii');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);
  header.writeUInt32LE(jsonChunk.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  return Buffer.concat([header, jsonChunk]);
};

const writeFile = (dir, relPath, bytes) => {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, bytes);
};

const writeWorldFixture = (root, { id, size, coords, withCanopy }) => {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    schemaVersion: 1,
    id,
    size,
    chunkSize: 64,
    chunksPerAxis: size / 64,
    horizonFile: 'world_horizon.glb',
    ...(withCanopy ? { canopyFile: 'canopy.glb' } : {}),
    textureFiles: ['textures/terrain_base.png'],
    chunks: coords.map(([cx, cz]) => ({ cx, cz })),
  };
  writeFile(dir, `${id}.world.json`, Buffer.from(JSON.stringify(manifest), 'utf8'));
  if (withCanopy) writeFile(dir, 'canopy.glb', makeMinimalGlb(3));
  writeFile(dir, 'world_horizon.glb', makeMinimalGlb(2));
  writeFile(dir, 'textures/terrain_base.png', Buffer.from([1, 2, 3, 4]));

  for (const [cx, cz] of coords) {
    writeFile(dir, worldChunkFile(cx, cz, 'glb'), makeMinimalGlb(1));
    writeFile(dir, worldChunkFile(cx, cz, 'nav'), Buffer.from([1]));
    writeFile(dir, worldChunkFile(cx, cz, 'meta'), Buffer.from(`{"cx":${cx},"cz":${cz}}`));
    writeFile(dir, worldChunkFile(cx, cz, 'height'), Buffer.from([0, 0, 255, 255]));
  }
  return dir;
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-compile-test-'));
try {
  const worlds = [
    {
      id: 'meadow_vale',
      outputRelDir: 'worlds/meadow-vale',
      size: 128,
      coords: [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ],
      withCanopy: false,
    },
    {
      id: 'harbor_keep',
      outputRelDir: 'worlds/harbor-keep',
      size: 192,
      coords: [
        [0, 0],
        [2, 1],
      ],
      withCanopy: true,
    },
  ];

  for (const world of worlds) {
    const dir = writeWorldFixture(tempRoot, world);
    const files = fs
      .readdirSync(dir, { recursive: true })
      .filter((file) => fs.statSync(path.join(dir, file)).isFile())
      .map((file) => file.split(path.sep).join('/'));
    writeFile(dir, 'unlisted.txt', Buffer.from('outside the receipt'));
    const built = { directory: dir, files };
    const pkg = collectWorldPackage(built, world.outputRelDir);
    assert.equal(pkg.worldMeta.chunks, world.coords.length);
    assert.equal(pkg.worldMeta.triangles, 2 + world.coords.length + (world.withCanopy ? 3 : 0));
    const outDir = path.join(tempRoot, 'catalog');
    const compiled = new Map([
      [world.id, { ...pkg, domain: 'world', sourcePath: 'docs/world.ashfox' }],
    ]);
    const publish = () => buildEntryRecord(world, compiled, { outDir });
    const record = publish();
    assert.equal(publish().downloadHref, record.downloadHref);
    const archive = record.downloadHref.split('?')[0].slice('/media/catalog/'.length);
    const entries = unzipSync(fs.readFileSync(path.join(outDir, archive)));
    assert.equal(Object.keys(entries).length, files.length);
    for (const file of files) {
      const output = path.posix.join(world.outputRelDir, file);
      const original = fs.readFileSync(path.join(dir, file));
      assert.deepEqual(Buffer.from(entries[output]), original, output);
      assert.deepEqual(fs.readFileSync(path.join(outDir, output)), original, output);
    }
    fs.unlinkSync(path.join(dir, 'textures/terrain_base.png'));
    assert.throws(() => collectWorldPackage(built, world.outputRelDir), /terrain_base.png/u);
  }

  // Regression guard: neither site world publication nor Three SDK streaming hardcodes chunks/c_.
  for (const rel of [
    'scripts/landing/build/compile.js',
    'packages/library/sdk/three/core/worldStream.ts',
  ]) {
    const source = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.equal(
      source.includes('chunks/c_'),
      false,
      `${rel} must derive chunk paths via worldChunkFile rather than hardcoding chunks/c_`,
    );
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log('world compile canonical chunk paths ok');
