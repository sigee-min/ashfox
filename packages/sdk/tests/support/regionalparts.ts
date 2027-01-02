import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { currentOf, publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { checkWorldFiles } from '../../../asset-build/src/bundle/regional/files';
import { verifyGeneration } from '../../../asset-build/src/bundle/regional/verify';
import { archivePack } from '../../../asset-build/src/packs/archive';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { openRegionalSource } from '../../../library/sdk/three/core/regionalSource';
import { assembleRegionalZip } from '../../../library/sdk/three/archive';
import { regionalFacts } from '../../../engine-core/src/export/regionalFacts';
import * as delivery from '../../../engine-core/src/export/targets/gltf/world/regional';
import { withDelivery } from '../../../engine-core/tests/support/regionalfaces';
import { COMPACT, COMPACT_KIT, deliveryWorld, hosted, listFiles } from './regionaldelivery';

/** A file over the cap lies in parts; tried below, at and above the size of the scene file. */
export const inParts = (offset: -1 | 0 | 1) =>
  withDelivery(async (whole) => {
    const source =
      offset < 0
        ? COMPACT
        : COMPACT.replace(/; }\s+zone core[^]*preview/, '; } preview').replaceAll('96m', '32m');
    const { world } = deliveryWorld(source, COMPACT_KIT);
    await publishRegional(whole, delivery.writeRegional(world));
    const kept = join(whole, 'generations', currentOf(whole)!.generation);
    const [size, indexSize] = ['scene.json', spec.REGIONAL_INDEX_FILE].map(
      (name) => statSync(join(kept, name)).size,
    ) as [number, number];
    const factsOf = (read: (path: string) => Uint8Array) => {
      const { generation, ...facts } = regionalFacts(read);
      assert.ok(generation);
      return facts;
    };
    const expected = factsOf((path) => readFileSync(join(whole, path)));
    const partBytes = size + offset;
    const out = mkdtempSync(join(whole, 'parts-'));
    const outputs = delivery.writeRegional({ ...world, partBytes });
    const { directory } = await publishRegional(out, outputs, { partBytes });
    const cut = partBytes < size;
    assert.equal(existsSync(join(directory, 'scene.json')), !cut);
    assert.equal(Boolean(currentOf(out)!.indexParts), indexSize > partBytes);
    const names = listFiles(out);
    const files = names.map((path) => ({ path, bytes: readFileSync(join(out, path)) }));
    const zip = archivePack('world', 'world', true, files, 0).at(-1)!;
    const read = unzipSync(zip.bytes);
    checkWorldFiles(Object.keys(read), (path) => read[path]!);
    assert.deepEqual(
      factsOf((path) => read[path]!),
      expected,
    );
    if (cut) await hosted(out);
    // The ZIP of the SDK holds the directory as it lies.
    const fetchFn = (async (url: string) =>
      new Response(readFileSync(join(out, url)))) as typeof fetch;
    if (cut || currentOf(out)!.indexParts) {
      const reader = await openRegionalSource('current.json', { fetchFn }, 'directory');
      assert.ok((await reader.ring([0, 0, 0])).tiles.size);
    }
    const pack = (prefix: string) => assembleRegionalZip('current.json', { fetchFn, prefix });
    const packed = await pack('w');
    assert.deepEqual(await (await pack('w')).arrayBuffer(), await packed.arrayBuffer());
    const entries = unzipSync(new Uint8Array(await packed.arrayBuffer()));
    assert.deepEqual(Object.keys(entries).sort(), names.map((name) => `w/${name}`).sort());
    assert.ok(names.every((name) => readFileSync(join(out, name)).equals(entries[`w/${name}`]!)));
    if (!cut) return;
    const longest = Math.max(...names.map((name) => Buffer.byteLength(name)));
    const prefix = '界' + 'w'.repeat(0xffff - longest - 4);
    assert.ok(
      unzipSync(new Uint8Array(await (await pack(prefix)).arrayBuffer()))[`${prefix}/current.json`],
    );
    await assert.rejects(pack(prefix + 'w'), /ZIP name length/);
    for (const [length, reason] of [
      [2 ** 32, /ZIP index size/],
      [2 ** 32 - 1, /ZIP directory offset/],
      [0xffff, /ZIP entry count/],
    ] as const) {
      const pointer = {
        generation: currentOf(out)!.generation,
        pages: [{ kind: 'metadata', offset: 0, length }],
        ...(length === 0xffff && {
          partBytes: 1,
          indexParts: Array(length).fill('x'),
        }),
      };
      await assert.rejects(
        assembleRegionalZip('current.json', {
          prefix: 'w',
          fetchFn: async (url) => {
            assert.equal(url, 'current.json');
            return Response.json(pointer);
          },
        }),
        reason,
      );
    }
    const [first, second] = ['000', '001'].map((at) => `scene.json.part-${at}.bin`);
    const parts = currentOf(out)!.indexParts;
    writeFileSync(join(directory, first!), 'x');
    const pointer = { generation: currentOf(out)!.generation, indexParts: parts };
    await assert.rejects(verifyGeneration(directory, pointer), /part-000\.bin does not match/);
    await assert.rejects(verifyGeneration(directory, pointer, null), /part-000\.bin does not/);
    rmSync(join(directory, second!));
    const rest = Object.keys(read).filter((path) => !path.endsWith(second!));
    assert.throws(() => checkWorldFiles(rest, (path) => read[path]!), /part-001\.bin is missing/);
  });
