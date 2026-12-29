import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { BuildFailure } from '@ashfox/asset-build';
import { checksums, cli, manifest, entry, files, packageManifest } from './contract';
import type { ReleaseResolver } from './ReleaseResolver';

type Release = Awaited<ReturnType<ReleaseResolver['resolve']>>;
function ensure(valid: unknown): asserts valid {
  if (!valid) throw Error('Incompatible package');
}
function octal(bytes: Buffer) {
  const value = bytes.toString('latin1');
  ensure(/^[0-7]+[ \0]*$/.test(value));
  return parseInt(value, 8);
}
function header(block: Buffer) {
  const sum = block.reduce((s, b, i) => s + (i >= 148 && i < 156 ? 32 : b), 0);
  ensure(
    octal(block.subarray(148, 156)) === sum &&
      block[156] === 48 &&
      block.subarray(257, 265).toString('latin1') === 'ustar\x0000' &&
      !block.subarray(157, 257).some(Boolean) &&
      !block.subarray(345).some(Boolean),
  );
  const name = ['package.json', ...files].find((file) => {
    const expected = Buffer.alloc(100);
    expected.write('package/' + file);
    return expected.equals(block.subarray(0, 100));
  });
  ensure(name && octal(block.subarray(100, 108)) === (name === entry ? 0o755 : 0o644));
  return { name, size: octal(block.subarray(124, 136)) };
}

function unpack(bytes: Buffer, version: string) {
  const tar = gunzipSync(bytes, { maxOutputLength: 128 * 2 ** 20 });
  ensure(tar.length % 512 === 0 && bytes.readUInt32LE(bytes.length - 4) === tar.length);
  const members = new Map<string, Buffer>();
  let offset = 0;
  while (offset < tar.length && tar[offset]) {
    const { name, size } = header(tar.subarray(offset, offset + 512));
    offset += 512;
    const end = offset + size;
    ensure(!members.has(name) && size > 0 && end <= tar.length);
    members.set(name, tar.subarray(offset, end));
    offset += Math.ceil(size / 512) * 512;
    ensure(!tar.subarray(end, offset).some(Boolean));
  }
  ensure(
    members.size === files.length + 1 &&
      tar.length - offset >= 1024 &&
      !tar.subarray(offset).some(Boolean),
  );
  ensure(Number(process.versions.node.split('.')[0]) >= 24);
  ensure(
    members.get('package.json')!.equals(Buffer.from(packageManifest(version, { node: '>=24' }))),
  );
  return members.get(entry)!;
}
async function download(release: Release, name: string) {
  const hash = createHash('sha256');
  const { bytes, digest } = await release.download(name, (chunk) => hash.update(chunk));
  const hex = hash.digest('hex');
  ensure(digest == null || digest === 'sha256:' + hex);
  return { bytes, hex };
}

export async function verifyPackage(release: Release) {
  try {
    const sums = (await download(release, manifest)).bytes;
    const digests = sums
      .toString('latin1')
      .split('\n')
      .map((line) => line.slice(0, 64));
    ensure(
      digests.slice(0, 2).every((hex) => /^[0-9a-f]{64}$/.test(hex)) &&
        sums.equals(Buffer.from(checksums((name) => (name === cli ? digests[0] : digests[1])))),
    );
    ensure(release.starterDigest == null || release.starterDigest === 'sha256:' + digests[1]);
    const payload = await download(release, cli);
    ensure(payload.hex === digests[0]);
    return unpack(payload.bytes, release.version);
  } catch (error) {
    if (error instanceof BuildFailure || (error instanceof Error && error.name === 'AbortError'))
      throw error;
    throw new BuildFailure(
      'upgrade.verification',
      'Release checksum or package validation failed.',
      1,
    );
  }
}
