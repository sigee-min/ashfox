import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { currentOf, publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { checkWorldFiles } from '../../../asset-build/src/bundle/regional/files';
import { verifyGeneration } from '../../../asset-build/src/bundle/regional/verify';
import { archivePack } from '../../../asset-build/src/packs/archive';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { assembleRegionalZip } from '../../../library/sdk/three/core/regionalZip';
import { regionalFacts } from '../../src/export/regionalFacts';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { registerTest } from '../support/pending';
import { deliveryWorld, hosted, NEAR, ready } from '../support/regionaldelivery';

/** A file over the cap lies in parts; tried below, at and above the size of the scene file. */
const inParts = async (world: delivery.RegionalWrite, whole: string, root: string) => {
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
  for (const partBytes of [size + 1, size, size - 1]) {
    const out = mkdtempSync(join(root, 'parts-'));
    const outputs = delivery.writeRegional({ ...world, partBytes });
    const { directory } = await publishRegional(out, outputs, { partBytes });
    const cut = partBytes < size;
    assert.equal(existsSync(join(directory, 'scene.json')), !cut);
    assert.equal(Boolean(currentOf(out)!.indexParts), indexSize > partBytes);
    const names = readdirSync(out, { recursive: true, encoding: 'utf8' }).filter((name) =>
      statSync(join(out, name)).isFile(),
    );
    const files = names.map((path) => ({ path, bytes: readFileSync(join(out, path)) }));
    const zip = archivePack('world', 'world', true, files, 0).at(-1)!;
    const read = unzipSync(zip.bytes);
    checkWorldFiles(Object.keys(read), (path) => read[path]!);
    assert.deepEqual(
      factsOf((path) => read[path]!),
      expected,
    );
    if (!cut) continue;
    await hosted(out);
    // The ZIP of the SDK holds the directory as it lies.
    const fetchFn = (async (url: string) =>
      new Response(readFileSync(join(out, url)))) as typeof fetch;
    const packed = await assembleRegionalZip('current.json', { fetchFn, prefix: 'w' });
    const entries = unzipSync(new Uint8Array(await packed.arrayBuffer()));
    assert.deepEqual(Object.keys(entries).sort(), names.map((name) => `w/${name}`).sort());
    assert.ok(names.every((name) => readFileSync(join(out, name)).equals(entries[`w/${name}`]!)));
    const [first, second] = ['000', '001'].map((at) => `scene.json.part-${at}.bin`);
    const parts = currentOf(out)!.indexParts;
    writeFileSync(join(directory, first!), 'x');
    const pointer = { generation: currentOf(out)!.generation, indexParts: parts };
    await assert.rejects(verifyGeneration(directory, pointer), /part-000\.bin does not match/);
    await assert.rejects(verifyGeneration(directory, pointer, null), /part-000\.bin does not/);
    rmSync(join(directory, second!));
    const rest = Object.keys(read).filter((path) => !path.endsWith(second!));
    assert.throws(() => checkWorldFiles(rest, (path) => read[path]!), /part-001\.bin is missing/);
  }
};

const run = async (): Promise<void> => {
  await ready();
  const { world } = deliveryWorld(NEAR);
  const root = mkdtempSync(join(tmpdir(), 'ashfox-publish-parts-'));
  try {
    await publishRegional(root, delivery.writeRegional(world));
    await inParts(world, root, mkdtempSync(join(root, 'split-')));
    console.log('regional publication in parts ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

registerTest(run());
