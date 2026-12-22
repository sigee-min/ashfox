'use strict';

const { sha256 } = require('@noble/hashes/sha2.js');
const { bytesToHex } = require('@noble/hashes/utils.js');
const { Zip, ZipPassThrough } = require('fflate');

const WORLD_DELIVERY_FILE = 'delivery.json';
const WORLD_PART_MAX_BYTES = 16 * 1024 * 1024;
const WORLD_OOO_MAX_BYTES = 2 * WORLD_PART_MAX_BYTES;
const WORLD_DELIVERY_CONCURRENCY = 4;
const VERSION_HASH_RE = /^[a-f0-9]{12}$/u;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const VERSIONED_URL_RE = /^\/media\/catalog\/[^\s?#]+\?v=[a-f0-9]{12}$/u;
const PART_SUFFIX_RE = /\.part-\d{3,}\.bin$/u;
const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.glb': 'model/gltf-binary',
  '.json': 'application/json',
  '.bin': 'application/octet-stream',
};
const PREVIEW_PLACEHOLDER_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const PREVIEW_GEN_RE = /^[a-f0-9]{16}$/u;
const PREVIEW_SLOT_IDS = ['base', 'mr', 'normal'];

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const isSafeRelativePath = (rel) => {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  if (rel.startsWith('/') || rel.includes('\\') || rel.includes('?') || rel.includes('#')) {
    return false;
  }
  if (/^[A-Za-z]:/u.test(rel) || /[\u0000-\u001f\u007f]/u.test(rel)) return false;
  const parts = rel.split('/');
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
};

const isSafeSameOriginUrl = (url) => {
  if (typeof url !== 'string' || !VERSIONED_URL_RE.test(url)) return false;
  const rel = url.split('?')[0].slice('/media/catalog/'.length);
  return isSafeRelativePath(rel);
};

const validateParts = (entry, entryPath, baseDir) => {
  if (!Array.isArray(entry.parts) || entry.parts.length === 0) {
    throw new Error(`World delivery ${entryPath} has empty parts list`);
  }
  if (entry.url !== undefined) {
    throw new Error(`World delivery ${entryPath} must not set both url and parts`);
  }
  let total = 0;
  const seen = new Set();
  for (let i = 0; i < entry.parts.length; i += 1) {
    const part = entry.parts[i];
    if (!part || typeof part !== 'object') {
      throw new Error(`World delivery ${entryPath} part ${i} is invalid`);
    }
    if (!isSafeSameOriginUrl(part.url)) {
      throw new Error(`World delivery ${entryPath} has unsafe part url: ${part.url}`);
    }
    const partPath = part.url.split('?')[0];
    const match = partPath.match(/\.part-(\d{3,})\.bin$/u);
    const expectedPath = `/media/catalog/${baseDir}/${entryPath}.part-${match?.[1] ?? ''}.bin`;
    if (!match || Number(match[1]) !== i || partPath !== expectedPath) {
      throw new Error(`World delivery ${entryPath} part ${i} is out of order: ${part.url}`);
    }
    if (seen.has(part.url)) {
      throw new Error(`World delivery ${entryPath} has duplicate part url: ${part.url}`);
    }
    seen.add(part.url);
    if (!Number.isSafeInteger(part.size) || part.size <= 0 || part.size > WORLD_PART_MAX_BYTES) {
      throw new Error(`World delivery ${entryPath} part ${i} exceeds part size cap: ${part.size}`);
    }
    if (typeof part.sha256 !== 'string' || !SHA256_HEX_RE.test(part.sha256)) {
      throw new Error(`World delivery ${entryPath} part ${i} has invalid sha256`);
    }
    total += part.size;
  }
  if (total !== entry.size) {
    throw new Error(`World delivery ${entryPath} parts total ${total} !== ${entry.size}`);
  }
};

const validatePreviewAssetRef = (ref, label, expectedPrefix) => {
  if (!ref || typeof ref !== 'object') throw new Error(`Invalid preview ref: ${label}`);
  if (!isSafeRelativePath(ref.path))
    throw new Error(`Unsafe preview path for ${label}: ${ref.path}`);
  if (!Number.isSafeInteger(ref.size) || ref.size <= 0 || ref.size > WORLD_PART_MAX_BYTES) {
    throw new Error(`Preview asset ${label} exceeds part size cap: ${ref.size}`);
  }
  if (typeof ref.sha256 !== 'string' || !SHA256_HEX_RE.test(ref.sha256)) {
    throw new Error(`Invalid preview sha256 for ${label}`);
  }
  if (!isSafeSameOriginUrl(ref.url)) {
    throw new Error(`Unsafe preview url for ${label}: ${ref.url}`);
  }
  const clean = ref.url.split('?')[0];
  if (clean !== `${expectedPrefix}${ref.path}`) {
    throw new Error(`Preview url mismatch for ${label}: ${ref.url}`);
  }
};

const validatePreviewRemap = (remap, sourceLayerCount, layerCount) => {
  if (
    !Number.isSafeInteger(sourceLayerCount) ||
    sourceLayerCount < layerCount ||
    !Array.isArray(remap) ||
    remap.length !== sourceLayerCount
  ) {
    throw new Error('Invalid preview remap table');
  }
  const seenTargets = new Set();
  for (const mapped of remap) {
    if (!Number.isInteger(mapped) || mapped < -1 || mapped >= layerCount) {
      throw new Error(`Preview remap entry out of bounds: ${mapped}`);
    }
    if (mapped >= 0) {
      if (seenTargets.has(mapped)) throw new Error(`Duplicate preview remap target: ${mapped}`);
      seenTargets.add(mapped);
    }
  }
  if (seenTargets.size !== layerCount) {
    throw new Error('Preview remap table is incomplete');
  }
};

const validatePreviewManifest = (preview, baseDir, filePaths) => {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) {
    throw new Error('World delivery preview must be an object');
  }
  if (preview.schemaVersion !== 1) {
    throw new Error(`Unsupported preview schemaVersion: ${preview.schemaVersion}`);
  }
  if (typeof preview.generation !== 'string' || !PREVIEW_GEN_RE.test(preview.generation)) {
    throw new Error(`Invalid preview generation: ${preview.generation}`);
  }
  if (preview.basisFormat !== 'UASTC') {
    throw new Error(`Unsupported preview basisFormat: ${preview.basisFormat}`);
  }
  if (
    !Number.isSafeInteger(preview.tilePx) ||
    preview.tilePx < 4 ||
    (preview.tilePx & (preview.tilePx - 1)) !== 0
  ) {
    throw new Error(`Invalid preview tilePx: ${preview.tilePx}`);
  }
  if (
    !Number.isSafeInteger(preview.layerCount) ||
    preview.layerCount < 1 ||
    preview.layerCount > 255
  ) {
    throw new Error(`Invalid preview layerCount: ${preview.layerCount}`);
  }
  const expectedMips = Math.floor(Math.log2(preview.tilePx)) + 1;
  if (preview.mipLevels !== expectedMips) {
    throw new Error(`Invalid preview mipLevels: ${preview.mipLevels}`);
  }
  validatePreviewRemap(preview.remap, preview.sourceLayerCount, preview.layerCount);
  const worldPrefix = `/media/catalog/${baseDir}/`;
  validatePreviewAssetRef(preview.descriptor, 'descriptor', worldPrefix);
  if (filePaths.has(preview.descriptor.path)) {
    throw new Error(`Preview descriptor overlaps delivery files: ${preview.descriptor.path}`);
  }
  if (!preview.arrays || typeof preview.arrays !== 'object') {
    throw new Error('World delivery preview missing arrays');
  }
  for (const id of PREVIEW_SLOT_IDS) {
    const entry = preview.arrays[id];
    validatePreviewAssetRef(entry, `arrays.${id}`, worldPrefix);
    if (filePaths.has(entry.path)) {
      throw new Error(`Preview array overlaps delivery files: ${entry.path}`);
    }
    if (!isSafeRelativePath(preview.sourcePngs?.[id])) {
      throw new Error(`Invalid preview sourcePngs.${id}`);
    }
  }
  validatePreviewAssetRef(preview.transcoder?.js, 'transcoder.js', '/media/catalog/');
  validatePreviewAssetRef(preview.transcoder?.wasm, 'transcoder.wasm', '/media/catalog/');
};

const validateWorldDelivery = (raw, expectedId) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('World delivery inventory must be an object');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported world delivery schemaVersion: ${raw.schemaVersion}`);
  }
  if (typeof raw.id !== 'string' || !raw.id || (expectedId && raw.id !== expectedId)) {
    throw new Error(`Unexpected world delivery id: ${raw.id}`);
  }
  if (!isSafeRelativePath(raw.baseDir)) {
    throw new Error(`Unsafe world delivery baseDir: ${raw.baseDir}`);
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    throw new Error('World delivery inventory has no files');
  }
  let prevPath = null;
  const filePaths = new Set();
  for (const entry of raw.files) {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid world delivery file entry');
    if (!isSafeRelativePath(entry.path)) {
      throw new Error(`Unsafe world delivery path: ${entry.path}`);
    }
    if (entry.path === WORLD_DELIVERY_FILE || PART_SUFFIX_RE.test(entry.path)) {
      throw new Error(`Forbidden world delivery entry: ${entry.path}`);
    }
    if (prevPath !== null && compareText(prevPath, entry.path) >= 0) {
      throw new Error(`World delivery paths not strictly sorted: ${entry.path}`);
    }
    prevPath = entry.path;
    filePaths.add(entry.path);
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(`Invalid world delivery size for ${entry.path}: ${entry.size}`);
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
      throw new Error(`Invalid world delivery sha256 for ${entry.path}`);
    }
    if (entry.parts !== undefined) {
      validateParts(entry, entry.path, raw.baseDir);
      continue;
    }
    if (!isSafeSameOriginUrl(entry.url)) {
      throw new Error(`Unsafe world delivery url for ${entry.path}: ${entry.url}`);
    }
    if (entry.url.split('?')[0] !== `/media/catalog/${raw.baseDir}/${entry.path}`) {
      throw new Error(`World delivery url mismatch for ${entry.path}: ${entry.url}`);
    }
    if (entry.size > WORLD_PART_MAX_BYTES) {
      throw new Error(`Unsplit world delivery entry exceeds part cap: ${entry.path}`);
    }
  }
  if (raw.preview !== undefined) validatePreviewManifest(raw.preview, raw.baseDir, filePaths);
  return raw;
};

const mimeForPath = (rel) => {
  const dot = rel.lastIndexOf('.');
  return (dot >= 0 && MIME_BY_EXT[rel.slice(dot).toLowerCase()]) || 'application/octet-stream';
};

const createByteVerifier = (expectedSize, expectedSha256, label) => {
  const hash = sha256.create();
  let size = 0;
  return {
    update(bytes) {
      size += bytes.byteLength;
      hash.update(bytes);
    },
    finish() {
      if (size !== expectedSize) {
        throw new Error(`Size mismatch for ${label}: ${size} !== ${expectedSize}`);
      }
      const digest = bytesToHex(hash.digest());
      if (digest !== expectedSha256) {
        throw new Error(`Digest mismatch for ${label}: ${digest} !== ${expectedSha256}`);
      }
    },
  };
};

const DEFAULT_ATLAS_SAMPLER_KEY = '{"magFilter":9729,"minFilter":9987,"wrapS":10497,"wrapT":10497}';

const canonicalSamplerKey = (sampler) =>
  JSON.stringify({
    magFilter: sampler?.magFilter ?? 9729,
    minFilter: sampler?.minFilter ?? 9987,
    wrapS: sampler?.wrapS ?? 10497,
    wrapT: sampler?.wrapT ?? 10497,
  });

// Whole-buffer SHA-256 uses Web Crypto only; callers require a secure context (HTTPS or localhost).
// Streaming multi-part whole-file verification uses createByteVerifier (@noble/hashes/sha2.js).
const sha256Hex = async (bytes, label) => {
  const subtle = globalThis.crypto?.subtle;
  if (typeof subtle?.digest !== 'function') {
    throw new Error(
      `World delivery requires Web Crypto (crypto.subtle.digest) in a secure context (HTTPS or localhost) to verify ${label}`,
    );
  }
  try {
    return bytesToHex(new Uint8Array(await subtle.digest('SHA-256', bytes)));
  } catch (err) {
    throw new Error(
      `Web Crypto SHA-256 digest failed for ${label}: ${err?.message || String(err)}`,
      { cause: err },
    );
  }
};

const extractGlbTextureRefs = (buffer) => {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const refs = new Map();
  const add = (uri, samplerKey) => {
    if (typeof uri !== 'string' || /^(data:|blob:)/iu.test(uri)) return;
    let keys = refs.get(uri);
    if (!keys) {
      keys = new Set();
      refs.set(uri, keys);
    }
    keys.add(samplerKey);
  };
  if (bytes.byteLength < 20) return refs;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) return refs;
  const jsonLen = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > bytes.byteLength) return refs;
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)));
  for (const tex of json.textures || []) {
    const uri = tex?.source === undefined ? undefined : json.images?.[tex.source]?.uri;
    const sampler = tex?.sampler === undefined ? null : (json.samplers?.[tex.sampler] ?? null);
    add(uri, canonicalSamplerKey(sampler));
  }
  for (const mat of json.materials || []) {
    add(mat?.extras?.ashfoxTerrainArray?.normalUri, DEFAULT_ATLAS_SAMPLER_KEY);
  }
  return refs;
};

const baseOrigin = () =>
  typeof window !== 'undefined' && window.location?.href
    ? window.location.href
    : 'http://127.0.0.1/';

const stripQueryHash = (url, origin = baseOrigin()) => {
  try {
    const parsed = new URL(url, origin);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url).split(/[?#]/u)[0];
  }
};

const deliveryUrlFor = (manifestOrDeliveryUrl) => {
  const parsed = new URL(manifestOrDeliveryUrl, baseOrigin());
  const delivery = parsed.pathname.endsWith(`/${WORLD_DELIVERY_FILE}`)
    ? parsed
    : new URL(WORLD_DELIVERY_FILE, parsed);
  const version = parsed.searchParams.get('v');
  delivery.search = version && VERSION_HASH_RE.test(version) ? `?v=${version}` : '';
  delivery.hash = '';
  return delivery.href;
};

const createLimiter = (max) => {
  let active = 0;
  const waiters = [];
  const run = async (task) => {
    if (active >= max) await new Promise((resolve) => waiters.push(resolve));
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  };
  run.max = max;
  return run;
};

const abortError = () => new DOMException('Aborted', 'AbortError');

const revokeBlobUrl = (url) => {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
};

const maybeEvictBlob = (shared, relPath, rec) => {
  if (!rec || rec.evicted || rec.holders > 0 || rec.inflight?.waiters > 0) return;
  rec.evicted = true;
  if (shared.blobs.get(relPath) === rec) shared.blobs.delete(relPath);
  revokeBlobUrl(rec.url);
};

const waitForShared = (entry, signal, onCancel, onClaim) => {
  if (signal?.aborted) return Promise.reject(abortError());
  entry.waiters += 1;
  return new Promise((resolve, reject) => {
    let settled = false;
    const leave = () => {
      if (settled) return false;
      settled = true;
      entry.waiters -= 1;
      signal?.removeEventListener('abort', onAbort);
      return true;
    };
    const onAbort = () => {
      if (!leave()) return;
      onCancel?.(entry);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (value) => {
        if (!leave()) return;
        try {
          resolve(onClaim ? onClaim(value) : value);
        } catch (err) {
          reject(err);
        }
      },
      (err) => leave() && reject(err),
    );
  });
};

const fetchVerifiedBytes = async (url, size, expectedSha256, label, fetchFn, signal) => {
  if (signal?.aborted) throw abortError();
  const res = await fetchFn(url, { signal });
  if (!res.ok) throw new Error(`Failed to fetch ${label} (${res.status}): ${url}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (signal?.aborted) throw abortError();
  if (bytes.byteLength !== size) {
    throw new Error(`Size mismatch for ${label}: ${bytes.byteLength} !== ${size}`);
  }
  const digest = await sha256Hex(bytes, label);
  if (digest !== expectedSha256) {
    throw new Error(`Digest mismatch for ${label}: ${digest} !== ${expectedSha256}`);
  }
  if (signal?.aborted) throw abortError();
  return bytes;
};

const readSplitFileBlob = async (entry, { fetchFn, signal, limit }) => {
  if (signal?.aborted) throw abortError();
  const count = entry.parts.length;
  const maxAhead = Math.max(1, limit.max || WORLD_DELIVERY_CONCURRENCY);
  const verifier = createByteVerifier(entry.size, entry.sha256, entry.path);
  const ready = new Map();
  const blobParts = new Array(count);
  let notify = null;
  const wake = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };
  const localAbort = new AbortController();
  const onParentAbort = () => {
    localAbort.abort();
    wake();
  };
  signal?.addEventListener('abort', onParentAbort, { once: true });
  let nextFetch = 0;
  let nextCommit = 0;
  let reservedBytes = 0;
  let inflight = 0;
  let failed = null;
  const drainReady = () => {
    while (ready.has(nextCommit)) {
      const bytes = ready.get(nextCommit);
      ready.delete(nextCommit);
      reservedBytes -= bytes.byteLength;
      verifier.update(bytes);
      blobParts[nextCommit] = new Blob([bytes]);
      nextCommit += 1;
    }
  };
  const startPart = (index, part) => {
    inflight += 1;
    reservedBytes += part.size;
    let inserted = false;
    void limit(async () => {
      const bytes = await fetchVerifiedBytes(
        part.url,
        part.size,
        part.sha256,
        `${entry.path}[${index}]`,
        fetchFn,
        localAbort.signal,
      );
      if (failed || localAbort.signal.aborted) return;
      ready.set(index, bytes);
      inserted = true;
      drainReady();
    })
      .catch((err) => {
        if (!failed) {
          failed = err;
          localAbort.abort();
        }
      })
      .finally(() => {
        if (!inserted) reservedBytes -= part.size;
        inflight -= 1;
        wake();
      });
  };
  try {
    while (nextCommit < count) {
      if (failed) throw failed;
      if (localAbort.signal.aborted) throw abortError();
      while (nextFetch < count && inflight < maxAhead && !failed) {
        const part = entry.parts[nextFetch];
        const overWindow =
          nextFetch > nextCommit &&
          (nextFetch - nextCommit >= maxAhead || reservedBytes + part.size > WORLD_OOO_MAX_BYTES);
        if (overWindow) break;
        startPart(nextFetch++, part);
      }
      if (nextCommit < count && !failed) {
        await new Promise((resolve) => {
          notify = resolve;
        });
      }
    }
    if (failed) throw failed;
    if (localAbort.signal.aborted) throw abortError();
    verifier.finish();
    return new Blob(blobParts, { type: mimeForPath(entry.path) });
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    localAbort.abort();
    ready.clear();
    blobParts.length = 0;
  }
};

const readEntryBlob = async (entry, { fetchFn, signal, limit }) => {
  if (entry.parts) return readSplitFileBlob(entry, { fetchFn, signal, limit });
  const bytes = await fetchVerifiedBytes(
    entry.url,
    entry.size,
    entry.sha256,
    entry.path,
    fetchFn,
    signal,
  );
  return new Blob([bytes], { type: mimeForPath(entry.path) });
};

const loadDeliveryInventory = async (deliveryUrl, { fetchFn = fetch, signal } = {}) => {
  const res = await fetchFn(deliveryUrl, { signal });
  if (!res.ok) throw new Error(`Failed to fetch world delivery (${res.status}): ${deliveryUrl}`);
  return validateWorldDelivery(await res.json());
};

const sharedDeliveries = new Map();

const acquireSharedDelivery = async (deliveryUrl, { fetchFn, signal, maxConcurrency }) => {
  if (signal?.aborted) throw abortError();
  const origin = new URL(deliveryUrl, baseOrigin()).origin;
  let shared = sharedDeliveries.get(deliveryUrl);
  if (!shared) {
    const controller = new AbortController();
    const limit = createLimiter(maxConcurrency);
    const promise = loadDeliveryInventory(deliveryUrl, {
      fetchFn,
      signal: controller.signal,
    }).then((inventory) => {
      const originDir = `${origin}/media/catalog/${inventory.baseDir}/`;
      const byPath = new Map();
      const byCleanUrl = new Map();
      for (const entry of inventory.files) {
        byPath.set(entry.path, entry);
        byCleanUrl.set(stripQueryHash(`${originDir}${entry.path}`, origin), entry);
      }
      return { inventory, byPath, byCleanUrl, originDir };
    });
    const entry = {
      controller,
      limit,
      origin,
      refs: 0,
      waiters: 0,
      blobGen: 0,
      promise,
      blobs: new Map(),
      inflightBlobs: new Map(),
      disposed: false,
    };
    promise.catch(() => {
      if (sharedDeliveries.get(deliveryUrl) === entry) sharedDeliveries.delete(deliveryUrl);
    });
    shared = entry;
    sharedDeliveries.set(deliveryUrl, shared);
  }
  shared.refs += 1;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    releaseSharedDelivery(deliveryUrl, shared);
  };
  let loaded;
  try {
    loaded = await waitForShared(shared, signal, release);
  } catch (err) {
    release();
    throw err;
  }
  return { shared, ...loaded };
};

const releaseSharedDelivery = (deliveryUrl, shared) => {
  if (shared.disposed) return;
  shared.refs -= 1;
  if (shared.refs > 0 || shared.waiters > 0) return;
  shared.disposed = true;
  if (sharedDeliveries.get(deliveryUrl) === shared) sharedDeliveries.delete(deliveryUrl);
  shared.controller.abort();
  for (const inf of shared.inflightBlobs.values()) inf.controller.abort();
  shared.inflightBlobs.clear();
  for (const rec of shared.blobs.values()) {
    if (!rec.evicted) {
      rec.evicted = true;
      revokeBlobUrl(rec.url);
    }
  }
  shared.blobs.clear();
};

/**
 * Opens a shared, ref-counted world delivery reader bound to one delivery.json inventory.
 * Concurrent consumers share verified Blob URL leases that revoke when the last lease releases.
 * Requires a secure context (HTTPS or localhost) for whole-buffer Web Crypto SHA-256 verification.
 */
const openWorldDelivery = async (
  manifestOrDeliveryUrl,
  { signal, fetchFn = fetch, maxConcurrency = WORLD_DELIVERY_CONCURRENCY, loadGlbImpl } = {},
) => {
  const deliveryUrl = deliveryUrlFor(manifestOrDeliveryUrl);
  const { shared, inventory, byPath, byCleanUrl, originDir } = await acquireSharedDelivery(
    deliveryUrl,
    {
      fetchFn,
      signal,
      maxConcurrency,
    },
  );
  let closed = false;
  const activeLeases = new Set();
  const previewControllers = new Set();
  let lastPreviewStats = null;
  const replacedCleanUrls = new Set();
  let previewAtlasSource = null;
  if (inventory.preview) {
    const pv = inventory.preview;
    for (const id of PREVIEW_SLOT_IDS) {
      const pngRel = pv.sourcePngs?.[id];
      if (pngRel) replacedCleanUrls.add(stripQueryHash(`${originDir}${pngRel}`, shared.origin));
    }
    previewAtlasSource = {
      generation: pv.generation,
      tilePx: pv.tilePx,
      layerCount: pv.layerCount,
      mipLevels: pv.mipLevels,
      sourceCols: pv.sourceCols,
      sourceRows: pv.sourceRows,
      sourceLayerCount: pv.sourceLayerCount,
      basisFormat: pv.basisFormat,
      remap: pv.remap,
      isIdentity: Boolean(pv.isIdentity),
      descriptor: pv.descriptor,
      arrays: pv.arrays,
      transcoder: pv.transcoder,
      fetchVerifiedBytes: (ref, reqSignal) =>
        fetchVerifiedBytes(ref.url, ref.size, ref.sha256, ref.path, fetchFn, reqSignal || signal),
      registerController: (ctrl) => {
        previewControllers.add(ctrl);
        return () => previewControllers.delete(ctrl);
      },
      onStats: (stats) => {
        lastPreviewStats = stats;
        globalThis.__ashfoxPreviewAtlasStats = stats;
      },
    };
  }

  const attachPreviewSourceToScene = (scene) => {
    if (!previewAtlasSource || !scene || typeof scene.traverse !== 'function') return;
    scene.traverse((obj) => {
      if (!obj?.isMesh || !obj.material) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        const ud = mat?.userData;
        if (!ud) continue;
        const a = ud.ashfoxTerrainArray;
        const isTerrain = Boolean(
          a && Number.isInteger(a.layerCount) && Number.isInteger(a.tilePx),
        );
        if (isTerrain || ud.ashfoxSss || ud.ashfoxScatterGrid) {
          ud.__ashfoxPreviewAtlas = previewAtlasSource;
        }
      }
    });
  };

  const bindLease = (relPath, rec) => {
    rec.holders += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeLeases.delete(release);
      rec.holders -= 1;
      maybeEvictBlob(shared, relPath, rec);
    };
    activeLeases.add(release);
    return { url: rec.url, release };
  };

  const acquireBlobUrl = (relPath, opts = {}) => {
    if (closed || shared.disposed || opts.signal?.aborted) return Promise.reject(abortError());
    const entry = byPath.get(relPath);
    if (!entry) return Promise.reject(new Error(`Unknown world delivery file: ${relPath}`));
    const live = shared.blobs.get(relPath);
    if (live && !live.evicted) return Promise.resolve(bindLease(relPath, live));
    let inf = shared.inflightBlobs.get(relPath);
    if (!inf) {
      const controller = new AbortController();
      shared.blobGen += 1;
      inf = { controller, generation: shared.blobGen, waiters: 0, record: null, promise: null };
      const currentInf = inf;
      inf.promise = (async () => {
        const blob = await readEntryBlob(entry, {
          fetchFn,
          signal: controller.signal,
          limit: shared.limit,
        });
        const isStale = () =>
          controller.signal.aborted ||
          shared.disposed ||
          shared.inflightBlobs.get(relPath) !== currentInf ||
          currentInf.waiters === 0;
        if (isStale()) throw abortError();
        const blobUrl = URL.createObjectURL(blob);
        if (isStale()) {
          revokeBlobUrl(blobUrl);
          throw abortError();
        }
        const rec = {
          url: blobUrl,
          generation: currentInf.generation,
          holders: 0,
          inflight: currentInf,
          evicted: false,
        };
        currentInf.record = rec;
        shared.blobs.set(relPath, rec);
        return rec;
      })().finally(() => {
        if (shared.inflightBlobs.get(relPath) === currentInf) shared.inflightBlobs.delete(relPath);
      });
      shared.inflightBlobs.set(relPath, inf);
    }
    return waitForShared(
      inf,
      opts.signal,
      (active) => {
        if (active.waiters !== 0) return;
        if (shared.inflightBlobs.get(relPath) === active) shared.inflightBlobs.delete(relPath);
        active.controller.abort();
        maybeEvictBlob(shared, relPath, active.record);
      },
      (rec) => {
        if (closed || shared.disposed || opts.signal?.aborted) {
          maybeEvictBlob(shared, relPath, rec);
          throw abortError();
        }
        return bindLease(relPath, rec);
      },
    );
  };

  const resolveBlobUrl = (url) => {
    const clean = stripQueryHash(url, shared.origin);
    if (replacedCleanUrls.has(clean)) return PREVIEW_PLACEHOLDER_DATA_URL;
    const entry = byCleanUrl.get(clean);
    if (!entry) return url;
    const live = shared.blobs.get(entry.path);
    return live && !live.evicted ? live.url : url;
  };

  const prepareBuffer = async (buffer, resourcePath, prepSignal, isTextureLive) => {
    if (prepSignal?.aborted || closed) throw abortError();
    const refs = extractGlbTextureRefs(buffer);
    const needed = new Set();
    for (const [uri, samplerKeys] of refs) {
      const resolved = stripQueryHash(
        new URL(uri, resourcePath || shared.origin).href,
        shared.origin,
      );
      if (replacedCleanUrls.has(resolved)) continue;
      const entry = byCleanUrl.get(resolved);
      if (!entry) continue;
      if (isTextureLive && [...samplerKeys].every((sk) => isTextureLive(uri, sk))) continue;
      needed.add(entry.path);
    }
    if (needed.size === 0) return () => {};
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort();
    prepSignal?.addEventListener('abort', onParentAbort, { once: true });
    const leases = [];
    let cancelled = false;
    const releaseAll = () => {
      while (leases.length) leases.pop().release();
    };
    try {
      const results = await Promise.allSettled(
        [...needed].map(async (relPath) => {
          const lease = await acquireBlobUrl(relPath, { signal: localAbort.signal });
          if (cancelled || localAbort.signal.aborted || closed) {
            lease.release();
            throw abortError();
          }
          leases.push(lease);
          return lease;
        }),
      );
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) {
        cancelled = true;
        localAbort.abort();
        releaseAll();
        throw failed.reason;
      }
      return releaseAll;
    } finally {
      prepSignal?.removeEventListener('abort', onParentAbort);
    }
  };

  const loadGlb = async (url, opts = {}) => {
    const gltf = await loadGlbImpl(url, {
      ...opts,
      fetchFn: scopedFetch,
      resolveUrl: resolveBlobUrl,
      prepareBuffer,
    });
    attachPreviewSourceToScene(gltf?.scene);
    return gltf;
  };

  const scopedFetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const clean = stripQueryHash(rawUrl, shared.origin);
    const entry = byCleanUrl.get(clean);
    if (!entry) return fetchFn(input, init);
    const reqSignal = init.signal || signal;
    const blob = await readEntryBlob(entry, { fetchFn, signal: reqSignal, limit: shared.limit });
    return new Response(blob, {
      status: 200,
      headers: {
        'Content-Type': mimeForPath(entry.path),
        'Content-Length': String(entry.size),
      },
    });
  };

  const dispose = () => {
    if (closed) return;
    closed = true;
    for (const ctrl of [...previewControllers]) ctrl.dispose();
    previewControllers.clear();
    for (const release of [...activeLeases]) release();
    releaseSharedDelivery(deliveryUrl, shared);
  };

  return {
    deliveryUrl,
    inventory,
    previewAtlasSource,
    getPreviewAtlasStats: () => lastPreviewStats,
    acquireBlobUrl,
    resolveBlobUrl,
    prepareBuffer,
    loadGlb,
    fetchFn: scopedFetch,
    dispose,
  };
};

/**
 * Streams a deterministic ZIP archive from delivery.json using fflate.
 * Each split file streams one verified <=16 MiB part at a time with bounded working memory.
 * Requires a secure context (HTTPS or localhost) for whole-buffer Web Crypto SHA-256 verification.
 */
const assembleWorldZip = async (deliveryUrl, { fetchFn = fetch, signal, onProgress } = {}) => {
  const inventory = await loadDeliveryInventory(deliveryUrl, { fetchFn, signal });
  const totalBytes = inventory.files.reduce((sum, entry) => sum + entry.size, 0);
  let doneBytes = 0;
  const zipChunks = [];
  let zipError = null;
  const zip = new Zip((err, data) => {
    if (err) {
      zipError = err;
      return;
    }
    if (data?.byteLength) zipChunks.push(data);
  });

  try {
    for (const entry of inventory.files) {
      if (signal?.aborted) throw abortError();
      const archivePath = `${inventory.baseDir}/${entry.path}`;
      const zipEntry = new ZipPassThrough(archivePath);
      zipEntry.mtime = new Date(1980, 0, 1, 0, 0, 0);
      zip.add(zipEntry);
      if (entry.parts) {
        const fileVerifier = createByteVerifier(entry.size, entry.sha256, entry.path);
        for (let i = 0; i < entry.parts.length; i += 1) {
          const part = entry.parts[i];
          const bytes = await fetchVerifiedBytes(
            part.url,
            part.size,
            part.sha256,
            `${entry.path}[${i}]`,
            fetchFn,
            signal,
          );
          const isLast = i === entry.parts.length - 1;
          fileVerifier.update(bytes);
          if (isLast) fileVerifier.finish();
          zipEntry.push(bytes, isLast);
          if (zipError) throw zipError;
          doneBytes += bytes.byteLength;
          if (onProgress && totalBytes > 0) onProgress(doneBytes / totalBytes);
        }
        continue;
      }
      const bytes = await fetchVerifiedBytes(
        entry.url,
        entry.size,
        entry.sha256,
        entry.path,
        fetchFn,
        signal,
      );
      zipEntry.push(bytes, true);
      if (zipError) throw zipError;
      doneBytes += bytes.byteLength;
      if (onProgress && totalBytes > 0) onProgress(doneBytes / totalBytes);
    }

    zip.end();
    if (zipError) throw zipError;
    if (signal?.aborted) throw abortError();
    return { inventory, blob: new Blob(zipChunks, { type: 'application/zip' }), chunks: zipChunks };
  } catch (err) {
    zipChunks.length = 0;
    throw err;
  }
};

const downloadWorldZip = async (deliveryUrl, { filename, signal, onProgress } = {}) => {
  const { inventory, blob } = await assembleWorldZip(deliveryUrl, { signal, onProgress });
  if (signal?.aborted) throw abortError();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || `${inventory.baseDir.split('/').pop()}.zip`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
};

module.exports = {
  WORLD_DELIVERY_FILE,
  WORLD_PART_MAX_BYTES,
  assembleWorldZip,
  downloadWorldZip,
  isSafeRelativePath,
  openWorldDelivery,
  validatePreviewRemap,
  validateWorldDelivery,
};
