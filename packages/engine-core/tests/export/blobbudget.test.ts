import assert from 'node:assert/strict';

import { BlobResolutionError, type ResolvedBlob } from '../../src/export/contract';
import { resolveGltfTextures } from '../../src/export/targets/gltf/material/textures';
import { validateResolvedTexture } from '../../src/export/targets/gltf/material/textureValidation';
import type { ProjectDocument, TextureAsset } from '../../src/model';
import { sha256ByteDigest } from '../../src/provenance/digest';
import { exportProject } from './fixture';

declare global {
  // The engine test harness waits for asynchronous module fixtures.
  var __ashfoxEngineTestPromises: Promise<void>[] | undefined;
  interface SharedArrayBuffer {
    grow(newByteLength: number): void;
  }
  interface SharedArrayBufferConstructor {
    new (byteLength: number, options?: { maxByteLength: number }): SharedArrayBuffer;
  }
}

const MIB = 1024 * 1024;
const TEXTURE_LIMIT = 80 * MIB;
const EXPORT_LIMIT = 256 * MIB;

const { document: baseDocument } = exportProject(undefined, 'blob-budget');
const baseTexture = Object.values(baseDocument.textures)[0]!;

const textureWith = (id: string, source: Partial<TextureAsset['source']>): TextureAsset => ({
  ...baseTexture,
  id,
  source: {
    bucket: 'budget',
    key: id,
    contentType: 'image/png',
    contentHash: 'opaque',
    ...source,
  },
});

const documentWith = (textures: readonly TextureAsset[]): ProjectDocument => ({
  ...baseDocument,
  textures: Object.fromEntries(textures.map((texture) => [texture.id, texture])),
});

const png = (bytes: Uint8Array): ResolvedBlob => ({
  bytes,
  contentType: 'image/png',
});

const failsWith =
  (code: BlobResolutionError['code'], assetId: string) =>
  (error: unknown): boolean =>
    error instanceof BlobResolutionError && error.code === code && error.assetId === assetId;

interface AllocationProbe {
  /** Lengths passed to `new Uint8Array(length)`, i.e. detached snapshots. */
  readonly snapshots: number[];
  /** Own string-key enumerations of any byte view. */
  keyScans: number;
}

/** Observes snapshot allocations and per-byte key enumeration while validation runs. */
const observe = (action: () => void, onSnapshot?: () => void): AllocationProbe => {
  const probe: AllocationProbe = { snapshots: [], keyScans: 0 };
  const NativeBytes = globalThis.Uint8Array;
  const natives = {
    ownKeys: Reflect.ownKeys,
    keys: Object.keys,
    getOwnPropertyNames: Object.getOwnPropertyNames,
  };
  const counted =
    <Result>(native: (value: object) => Result) =>
    (value: object): Result => {
      if (ArrayBuffer.isView(value)) probe.keyScans += 1;
      return native(value);
    };
  globalThis.Uint8Array = new Proxy(NativeBytes, {
    construct(target, args, newTarget): object {
      if (typeof args[0] === 'number') {
        probe.snapshots.push(args[0]);
        onSnapshot?.();
      }
      return Reflect.construct(
        target,
        args,
        newTarget === globalThis.Uint8Array ? target : newTarget,
      );
    },
  });
  Reflect.ownKeys = counted(natives.ownKeys);
  Object.keys = counted(natives.keys);
  Object.getOwnPropertyNames = counted(natives.getOwnPropertyNames);
  try {
    action();
  } finally {
    globalThis.Uint8Array = NativeBytes;
    Reflect.ownKeys = natives.ownKeys;
    Object.keys = natives.keys;
    Object.getOwnPropertyNames = natives.getOwnPropertyNames;
  }
  return probe;
};

const testLargeSnapshot = (): void => {
  const bytes = new Uint8Array(32 * MIB);
  bytes[0] = 7;
  bytes[bytes.length - 1] = 9;
  const texture = textureWith('large', { byteLength: bytes.length });
  const budget = { remainingBytes: bytes.length };
  let sealed: ResolvedBlob | undefined;
  const probe = observe(() => {
    sealed = validateResolvedTexture(texture, png(bytes), budget);
  });
  assert.equal(probe.keyScans, 0, 'Validation must not enumerate one key per byte.');
  assert.deepEqual(probe.snapshots, [bytes.length], 'One exact snapshot must be allocated.');
  assert.equal(budget.remainingBytes, 0, 'An exact-fit texture must consume the whole budget.');
  bytes.fill(1);
  assert.equal(sealed?.bytes[0], 7);
  assert.equal(sealed?.bytes[bytes.length - 1], 9);
};

const testExtraFieldIsDropped = (): void => {
  const bytes = Object.assign(Uint8Array.of(1, 2, 3), { extra: 1 });
  const texture = textureWith('extra', {
    contentHash: sha256ByteDigest(Uint8Array.of(1, 2, 3)),
  });
  const sealed = validateResolvedTexture(texture, png(bytes), {
    remainingBytes: 3,
  });
  assert.deepEqual(Reflect.ownKeys(sealed.bytes), ['0', '1', '2']);
};

const testRejectsBeforeSnapshot = (): void => {
  const cases = [
    {
      code: 'blob.byte_length_mismatch',
      length: 4 * MIB,
      declared: 4 * MIB - 1,
      budget: 8 * MIB,
    },
    {
      code: 'blob.byte_length_mismatch',
      length: 4 * MIB,
      declared: 4 * MIB + 1,
      budget: 8 * MIB,
    },
    {
      code: 'blob.byte_limit_exceeded',
      length: TEXTURE_LIMIT + 1,
      budget: EXPORT_LIMIT,
    },
    { code: 'blob.byte_limit_exceeded', length: 4 * MIB, budget: 4 * MIB - 1 },
    { code: 'blob.invalid_bytes', length: 0, budget: EXPORT_LIMIT },
  ] as const;
  for (const entry of cases) {
    const bytes = new Uint8Array(entry.length);
    const texture = textureWith(
      'rejected',
      'declared' in entry ? { byteLength: entry.declared } : {},
    );
    const budget = { remainingBytes: entry.budget };
    const probe = observe(() => {
      assert.throws(
        () => validateResolvedTexture(texture, png(bytes), budget),
        failsWith(entry.code, 'rejected'),
      );
    });
    assert.deepEqual(probe, { snapshots: [], keyScans: 0 }, `${entry.code} must not allocate.`);
    assert.equal(budget.remainingBytes, entry.budget, 'A rejected texture must not be charged.');
  }
};

const testConcurrentPayloads = async (): Promise<void> => {
  const payloads = new Map(
    ['a', 'b', 'c'].map((id, index) => [id, new Uint8Array(4 * MIB).fill(index + 1)]),
  );
  const textures = [...payloads].map(([id, bytes]) =>
    textureWith(id, {
      byteLength: bytes.length,
      contentHash: sha256ByteDigest(bytes),
    }),
  );
  const resolved = await resolveGltfTextures(documentWith(textures), async (source) =>
    png(payloads.get(source.key)!),
  );
  for (const bytes of payloads.values()) bytes.fill(0);
  assert.deepEqual([...resolved.keys()], ['a', 'b', 'c']);
  for (const texture of textures) {
    assert.equal(sha256ByteDigest(resolved.get(texture.id)!.bytes), texture.source.contentHash);
  }
};

const testAggregateLimit = async (): Promise<void> => {
  const shared = new Uint8Array(EXPORT_LIMIT / 4);
  const textures = ['a', 'b', 'c', 'd'].map((id) => textureWith(id, {}));
  const resolver = async (source: TextureAsset['source']): Promise<ResolvedBlob> =>
    png(source.key === 'e' ? Uint8Array.of(1) : shared);
  assert.equal((await resolveGltfTextures(documentWith(textures), resolver)).size, 4);
  await assert.rejects(
    resolveGltfTextures(documentWith([...textures, textureWith('e', {})]), resolver),
    failsWith('blob.byte_limit_exceeded', 'e'),
    'Individually valid textures must fail closed once the export budget is spent.',
  );
};

const testGrowingSharedView = (): void => {
  const shared = new SharedArrayBuffer(4, { maxByteLength: 8 });
  const bytes = new Uint8Array(shared);
  bytes.set([0x89, 0x50, 0x4e, 0x47]);
  const texture = textureWith('growing', { byteLength: 4 });
  const budget = { remainingBytes: EXPORT_LIMIT };
  let grew = false;
  const probe = observe(
    () => {
      assert.throws(
        () => validateResolvedTexture(texture, png(bytes), budget),
        failsWith('blob.invalid_bytes', 'growing'),
      );
    },
    () => {
      if (!grew) {
        grew = true;
        shared.grow(8);
      }
    },
  );
  assert.equal(grew, true, 'The test must grow the SharedArrayBuffer before copying.');
  assert.deepEqual(probe, { snapshots: [4], keyScans: 0 });
  assert.equal(budget.remainingBytes, EXPORT_LIMIT, 'A failed snapshot must refund its budget.');
};

const run = async (): Promise<void> => {
  testLargeSnapshot();
  testExtraFieldIsDropped();
  testRejectsBeforeSnapshot();
  testGrowingSharedView();
  await testConcurrentPayloads();
  await testAggregateLimit();
  console.log('resolved texture byte budgets ok');
};

const pending = run();
if (globalThis.__ashfoxEngineTestPromises) {
  globalThis.__ashfoxEngineTestPromises.push(pending);
} else {
  void pending.catch((error: unknown) => {
    setImmediate(() => {
      throw error;
    });
  });
}
