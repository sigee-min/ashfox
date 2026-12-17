import assert from 'node:assert/strict';

import { compileProjectBundleResolved } from '../../src/export/pipeline/compile';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { canonicalTextureBytes } from '../../src/export/texture';
import {
  BlobResolutionError,
  type BinaryExportFile,
  type ResolvedBlob,
} from '../../src/export/contract';
import { resolveGltfTextures } from '../../src/export/targets/gltf/material/textures';
import { validateResolvedTexture } from '../../src/export/targets/gltf/material/textureValidation';
import type { ProjectDocument, TextureAsset } from '../../src/model';
import { sha256ByteDigest } from '../../src/provenance/digest';
import { registerTest } from '../support/pending';
import { binaryFiles, exportProject, parseGlbJson, PBR_ASSET_SOURCE } from './fixture';

declare global {
  interface SharedArrayBuffer {
    grow(newByteLength: number): void;
  }
  interface SharedArrayBufferConstructor {
    new (byteLength: number, options?: { maxByteLength: number }): SharedArrayBuffer;
  }
}

const glbJson = (file: BinaryExportFile): Readonly<Record<string, unknown>> =>
  parseGlbJson<Readonly<Record<string, unknown>>>(file.data);

const checkPixelOwnership = async (): Promise<void> => {
  const project = exportProject(PBR_ASSET_SOURCE, 'sealed-pbr');
  const textures = Object.values(project.document.textures);
  assert.equal(textures.length, 1);
  const texture = textures[0]!;
  const raster = texture.pbr?.metallicRoughness;
  assert.ok(raster && Object.isFrozen(raster) && raster.rgba instanceof Uint8Array);
  const alias = new Uint8Array(raster.rgba.buffer, raster.rgba.byteOffset, 4);
  const bytes = canonicalTextureBytes(project.document, texture);
  const compile = () =>
    compileProjectBundleResolved(
      project,
      { target: 'glb', modelPath: 'sealed_pbr' },
      {
        resolveBlob: async () => ({
          bytes,
          contentType: texture.source.contentType,
        }),
      },
    );

  const first = await compile();
  const pending = compile();
  alias[1] ^= 255;
  const second = await pending;
  assert.ok(binaryFiles(first).length > 0);
  assert.deepEqual(binaryFiles(second), binaryFiles(first));
  assert.notEqual(binaryFiles(first)[0]!.data.buffer, binaryFiles(second)[0]!.data.buffer);
  await assert.rejects(compile(), /document do not agree/);
  alias[1] ^= 255;
  assert.deepEqual(binaryFiles(await compile()), binaryFiles(first));
};

const run = async (): Promise<void> => {
  await checkPixelOwnership();
  const authority = exportProject(undefined, 'async-export-snapshot');
  const document = structuredClone(authority.document);
  const originalNodeCount = Object.keys(document.scene.nodes).length;
  assert.ok(originalNodeCount > 0);
  const textureBytes = new Map(
    Object.values(document.textures).map((texture) => [
      texture.source.key,
      {
        bytes: canonicalTextureBytes(document, texture),
        contentType: texture.source.contentType,
      },
    ]),
  );
  let enterResolver: (() => void) | undefined;
  let releaseResolver: (() => void) | undefined;
  const entered = new Promise<void>((resolveEntered) => {
    enterResolver = resolveEntered;
  });
  const release = new Promise<void>((resolveRelease) => {
    releaseResolver = resolveRelease;
  });
  const pending = exportGltfResolved(
    document,
    { target: 'glb', modelPath: 'async_snapshot' },
    authority.build,
    {
      resolveBlob: async (blob) => {
        enterResolver?.();
        await release;
        return textureBytes.get(blob.key) ?? null;
      },
    },
  );
  await entered;
  document.scene.nodes = {};
  releaseResolver?.();
  const bundle = await pending;
  const model = bundle.files.find(
    (file): file is BinaryExportFile => file.kind === 'binary' && file.role === 'model',
  );
  assert.ok(model);
  const json = glbJson(model);
  assert.equal(Array.isArray(json.nodes), true);
  assert.ok(
    (json.nodes as unknown[]).length >= originalNodeCount,
    'The async artifact must consume the immutable entry scene snapshot.',
  );
  assert.ok(
    Array.isArray(json.meshes) && json.meshes.length > 0,
    'The async artifact must preserve scene meshes across caller mutation.',
  );
  const sealedModelBytes = model.data.slice();
  for (const resolved of textureBytes.values()) resolved.bytes.fill(0);
  assert.deepEqual(
    model.data,
    sealedModelBytes,
    'Resolver-owned bytes must not remain aliased into the artifact.',
  );

  const fresh = exportProject(undefined, 'async-export-hash');
  const freshTexture = Object.values(fresh.document.textures)[0]!;
  const corruptBytes = canonicalTextureBytes(fresh.document, freshTexture);
  corruptBytes[corruptBytes.length - 1] ^= 1;
  await assert.rejects(
    compileProjectBundleResolved(
      fresh,
      {
        target: 'glb',
        modelPath: 'async_hash',
      },
      {
        resolveBlob: async () => ({
          bytes: corruptBytes,
          contentType: freshTexture.source.contentType,
        }),
      },
    ),
    (error: unknown) =>
      error instanceof BlobResolutionError && error.code === 'blob.content_hash_mismatch',
  );

  let resolvedReads = 0;
  const accessorBlob = { contentType: freshTexture.source.contentType } as Record<string, unknown>;
  Object.defineProperty(accessorBlob, 'bytes', {
    enumerable: true,
    get: () => {
      resolvedReads += 1;
      return corruptBytes;
    },
  });
  await assert.rejects(
    compileProjectBundleResolved(
      fresh,
      {
        target: 'glb',
        modelPath: 'async_accessor',
      },
      { resolveBlob: async () => accessorBlob as never },
    ),
    (error: unknown) => error instanceof BlobResolutionError && error.code === 'blob.invalid_bytes',
  );
  assert.equal(resolvedReads, 0, 'Resolved blob accessors must reject without one attacker read.');

  const validBytes = canonicalTextureBytes(fresh.document, freshTexture);
  class ForeignBytes extends Uint8Array {}
  const symbolBytes = validBytes.slice();
  let iteratorReads = 0;
  Object.defineProperty(symbolBytes, Symbol.iterator, {
    configurable: true,
    get: () => {
      iteratorReads += 1;
      throw new Error('iterator read');
    },
  });
  const fakeHole = Object.create(Uint8Array.prototype) as Record<string, number>;
  Object.defineProperty(fakeHole, '0', { value: validBytes[0], enumerable: true });
  const disguised = new Uint16Array(validBytes);
  Object.setPrototypeOf(disguised, Uint8Array.prototype);
  const dataView = new DataView(new ArrayBuffer(validBytes.length));
  Object.setPrototypeOf(dataView, Uint8Array.prototype);
  const detached = validBytes.slice();
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  const proxied = new Proxy(validBytes, {
    get() {
      throw new Error('caller getter');
    },
  });
  for (const bytes of [
    new ForeignBytes(validBytes),
    symbolBytes,
    fakeHole,
    disguised,
    dataView,
    detached,
    proxied,
  ])
    assert.throws(
      () =>
        validateResolvedTexture(
          freshTexture,
          {
            bytes: bytes as Uint8Array,
            contentType: freshTexture.source.contentType,
          },
          { remainingBytes: validBytes.length * 2 },
        ),
      (error: unknown) =>
        error instanceof BlobResolutionError && error.code === 'blob.invalid_bytes',
    );
  assert.equal(iteratorReads, 0, 'Exact byte validation must not consult a caller iterator.');
  const offsetBuffer = new Uint8Array(validBytes.length + 16);
  offsetBuffer.set(validBytes, 8);
  const offsetView = offsetBuffer.subarray(8, 8 + validBytes.length);
  const independent = validateResolvedTexture(
    freshTexture,
    { bytes: offsetView, contentType: freshTexture.source.contentType },
    { remainingBytes: validBytes.length },
  ).bytes;
  offsetView.fill(0);
  assert.deepEqual(
    independent,
    validBytes,
    'Native byte copying must respect view offsets and detach output from caller storage.',
  );

  let toStringReads = 0;
  const hostileType = {};
  Object.defineProperty(hostileType, 'toString', {
    get: () => {
      toStringReads += 1;
      throw new Error('content type coercion');
    },
  });
  assert.throws(
    () =>
      validateResolvedTexture(
        freshTexture,
        { bytes: validBytes, contentType: hostileType as never },
        { remainingBytes: validBytes.length },
      ),
    (error: unknown) =>
      error instanceof BlobResolutionError && error.code === 'blob.content_type_mismatch',
  );
  assert.equal(toStringReads, 0, 'A non-string content type must reject before attacker coercion.');
  await testBlobByteBudgets(authority.document);
  console.log('async export authority, blob snapshots and byte budgets ok');
};

const testBlobByteBudgets = async (baseDocument: ProjectDocument): Promise<void> => {
  const MIB = 1024 * 1024;
  const TEXTURE_LIMIT = 80 * MIB;
  const EXPORT_LIMIT = 256 * MIB;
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
  const docWith = (textures: readonly TextureAsset[]): ProjectDocument => ({
    ...baseDocument,
    textures: Object.fromEntries(textures.map((t) => [t.id, t])),
  });
  const png = (bytes: Uint8Array): ResolvedBlob => ({ bytes, contentType: 'image/png' });
  const failsWith = (code: BlobResolutionError['code'], assetId: string) => (error: unknown) =>
    error instanceof BlobResolutionError && error.code === code && error.assetId === assetId;
  const observe = (action: () => void, onSnapshot?: () => void) => {
    const probe = { snapshots: [] as number[], keyScans: 0 };
    const NativeBytes = globalThis.Uint8Array;
    const natives = {
      ownKeys: Reflect.ownKeys,
      keys: Object.keys,
      getOwnPropertyNames: Object.getOwnPropertyNames,
    };
    const counted =
      <R>(native: (v: object) => R) =>
      (v: object): R => {
        if (ArrayBuffer.isView(v)) probe.keyScans += 1;
        return native(v);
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

  // Large exact-fit snapshot without key scans.
  const largeBytes = new Uint8Array(32 * MIB);
  largeBytes[0] = 7;
  largeBytes[largeBytes.length - 1] = 9;
  const largeBudget = { remainingBytes: largeBytes.length };
  let sealed: ResolvedBlob | undefined;
  const largeProbe = observe(() => {
    sealed = validateResolvedTexture(
      textureWith('large', { byteLength: largeBytes.length }),
      png(largeBytes),
      largeBudget,
    );
  });
  assert.equal(largeProbe.keyScans, 0);
  assert.deepEqual(largeProbe.snapshots, [largeBytes.length]);
  assert.equal(largeBudget.remainingBytes, 0);
  largeBytes.fill(1);
  assert.equal(sealed?.bytes[0], 7);
  assert.equal(sealed?.bytes[largeBytes.length - 1], 9);

  // Extra fields dropped on sealed byte snapshot.
  const extraBytes = Object.assign(Uint8Array.of(1, 2, 3), { extra: 1 });
  assert.deepEqual(
    Reflect.ownKeys(
      validateResolvedTexture(
        textureWith('extra', { contentHash: sha256ByteDigest(Uint8Array.of(1, 2, 3)) }),
        png(extraBytes),
        { remainingBytes: 3 },
      ).bytes,
    ),
    ['0', '1', '2'],
  );

  // Rejects before snapshot allocation & leaves budget intact.
  for (const entry of [
    { code: 'blob.byte_length_mismatch', length: 4 * MIB, declared: 4 * MIB - 1, budget: 8 * MIB },
    { code: 'blob.byte_length_mismatch', length: 4 * MIB, declared: 4 * MIB + 1, budget: 8 * MIB },
    { code: 'blob.byte_limit_exceeded', length: TEXTURE_LIMIT + 1, budget: EXPORT_LIMIT },
    { code: 'blob.byte_limit_exceeded', length: 4 * MIB, budget: 4 * MIB - 1 },
    { code: 'blob.invalid_bytes', length: 0, budget: EXPORT_LIMIT },
  ] as const) {
    const bytes = new Uint8Array(entry.length);
    const budget = { remainingBytes: entry.budget };
    const probe = observe(() =>
      assert.throws(
        () =>
          validateResolvedTexture(
            textureWith('rejected', 'declared' in entry ? { byteLength: entry.declared } : {}),
            png(bytes),
            budget,
          ),
        failsWith(entry.code, 'rejected'),
      ),
    );
    assert.deepEqual(probe, { snapshots: [], keyScans: 0 });
    assert.equal(budget.remainingBytes, entry.budget);
  }

  // Growing SharedArrayBuffer fails closed and refunds budget.
  const sharedSab = new SharedArrayBuffer(4, { maxByteLength: 8 });
  const sabBytes = new Uint8Array(sharedSab);
  sabBytes.set([0x89, 0x50, 0x4e, 0x47]);
  const sabBudget = { remainingBytes: EXPORT_LIMIT };
  let grew = false;
  const sabProbe = observe(
    () =>
      assert.throws(
        () =>
          validateResolvedTexture(
            textureWith('growing', { byteLength: 4 }),
            png(sabBytes),
            sabBudget,
          ),
        failsWith('blob.invalid_bytes', 'growing'),
      ),
    () => {
      if (!grew) {
        grew = true;
        sharedSab.grow(8);
      }
    },
  );
  assert.equal(grew, true);
  assert.deepEqual(sabProbe, { snapshots: [4], keyScans: 0 });
  assert.equal(sabBudget.remainingBytes, EXPORT_LIMIT);

  // Concurrent payloads detach from caller buffers; aggregate limit rejects 5th texture.
  const payloads = new Map(
    ['a', 'b', 'c'].map((id, i) => [id, new Uint8Array(4 * MIB).fill(i + 1)]),
  );
  const concTextures = [...payloads].map(([id, bytes]) =>
    textureWith(id, { byteLength: bytes.length, contentHash: sha256ByteDigest(bytes) }),
  );
  const resolved = await resolveGltfTextures(docWith(concTextures), async (src) =>
    png(payloads.get(src.key)!),
  );
  for (const b of payloads.values()) b.fill(0);
  assert.deepEqual([...resolved.keys()], ['a', 'b', 'c']);
  for (const t of concTextures)
    assert.equal(sha256ByteDigest(resolved.get(t.id)!.bytes), t.source.contentHash);

  const quarter = new Uint8Array(EXPORT_LIMIT / 4);
  const aggTextures = ['a', 'b', 'c', 'd'].map((id) => textureWith(id, {}));
  const aggResolver = async (src: TextureAsset['source']): Promise<ResolvedBlob> =>
    png(src.key === 'e' ? Uint8Array.of(1) : quarter);
  assert.equal((await resolveGltfTextures(docWith(aggTextures), aggResolver)).size, 4);
  await assert.rejects(
    resolveGltfTextures(docWith([...aggTextures, textureWith('e', {})]), aggResolver),
    failsWith('blob.byte_limit_exceeded', 'e'),
  );
};

registerTest(run());
