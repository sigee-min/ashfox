'use strict';

const { sha256 } = require('@noble/hashes/sha2.js');
const { bytesToHex } = require('@noble/hashes/utils.js');
const { Zip, ZipPassThrough } = require('fflate');

const WORLD_DELIVERY_FILE = 'delivery.json';
const WORLD_PART_MAX_BYTES = 16 * 1024 * 1024;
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
  '.glb': 'model/gltf-binary',
  '.json': 'application/json',
  '.bin': 'application/octet-stream',
};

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

const verifyBytes = (bytes, expectedSize, expectedSha256, label) => {
  const verifier = createByteVerifier(expectedSize, expectedSha256, label);
  verifier.update(bytes);
  verifier.finish();
};

const extractGlbTextureUris = (buffer) => {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 20) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) return [];
  const jsonLen = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > bytes.byteLength) return [];
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)));
  const uris = new Set();
  for (const img of json.images || []) {
    if (typeof img?.uri === 'string' && !/^(data:|blob:)/iu.test(img.uri)) uris.add(img.uri);
  }
  for (const mat of json.materials || []) {
    const normalUri = mat?.extras?.ashfoxTerrainArray?.normalUri;
    if (typeof normalUri === 'string' && !/^(data:|blob:)/iu.test(normalUri)) {
      uris.add(normalUri);
    }
  }
  return [...uris];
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
  return run;
};

const abortError = () => new DOMException('Aborted', 'AbortError');

const waitForShared = (entry, signal, onCancel) => {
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
      (value) => leave() && resolve(value),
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
  verifyBytes(bytes, size, expectedSha256, label);
  return bytes;
};

const readSplitFileParts = async (entry, { fetchFn, signal, limit }) => {
  const parts = new Array(entry.parts.length);
  await Promise.all(
    entry.parts.map((part, index) =>
      limit(async () => {
        parts[index] = await fetchVerifiedBytes(
          part.url,
          part.size,
          part.sha256,
          `${entry.path}[${index}]`,
          fetchFn,
          signal,
        );
      }),
    ),
  );
  const verifier = createByteVerifier(entry.size, entry.sha256, entry.path);
  for (const part of parts) verifier.update(part);
  verifier.finish();
  return parts;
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
      promise,
      blobUrls: new Map(),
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
  for (const url of shared.blobUrls.values()) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  }
  shared.blobUrls.clear();
};

/**
 * Opens a shared, ref-counted world delivery reader bound to one delivery.json inventory.
 * Concurrent holders (e.g. hero backdrop + stage world) share assembled texture Blob URLs.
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
  const cleanBlobUrlMap = new Map();
  const cleanPathUrl = (relPath) => stripQueryHash(`${originDir}${relPath}`, shared.origin);

  const ensureBlobUrl = (relPath, opts = {}) => {
    const entry = byPath.get(relPath);
    if (!entry) return Promise.reject(new Error(`Unknown world delivery file: ${relPath}`));
    const cached = shared.blobUrls.get(relPath);
    if (cached) {
      cleanBlobUrlMap.set(cleanPathUrl(relPath), cached);
      return Promise.resolve(cached);
    }
    let inf = shared.inflightBlobs.get(relPath);
    if (!inf) {
      const controller = new AbortController();
      inf = { controller, waiters: 0, promise: null };
      inf.promise = (async () => {
        const parts = entry.parts
          ? await readSplitFileParts(entry, {
              fetchFn,
              signal: controller.signal,
              limit: shared.limit,
            })
          : [
              await fetchVerifiedBytes(
                entry.url,
                entry.size,
                entry.sha256,
                entry.path,
                fetchFn,
                controller.signal,
              ),
            ];
        if (controller.signal.aborted || shared.disposed) throw abortError();
        const blobUrl = URL.createObjectURL(new Blob(parts, { type: mimeForPath(entry.path) }));
        if (controller.signal.aborted || shared.disposed) {
          URL.revokeObjectURL(blobUrl);
          throw abortError();
        }
        shared.blobUrls.set(relPath, blobUrl);
        return blobUrl;
      })().finally(() => {
        if (shared.inflightBlobs.get(relPath) === inf) shared.inflightBlobs.delete(relPath);
      });
      shared.inflightBlobs.set(relPath, inf);
    }
    return waitForShared(inf, opts.signal, (active) => {
      if (active.waiters !== 0) return;
      if (shared.inflightBlobs.get(relPath) === active) shared.inflightBlobs.delete(relPath);
      active.controller.abort();
    }).then((blobUrl) => {
      cleanBlobUrlMap.set(cleanPathUrl(relPath), blobUrl);
      return blobUrl;
    });
  };

  const resolveBlobUrl = (url) => {
    const clean = stripQueryHash(url, shared.origin);
    const local = cleanBlobUrlMap.get(clean);
    if (local) return local;
    const entry = byCleanUrl.get(clean);
    if (!entry) return url;
    const sharedUrl = shared.blobUrls.get(entry.path);
    return sharedUrl || url;
  };

  const prepareBuffer = async (buffer, resourcePath, prepSignal) => {
    const uris = extractGlbTextureUris(buffer);
    const needed = new Set();
    for (const uri of uris) {
      const resolved = stripQueryHash(
        new URL(uri, resourcePath || shared.origin).href,
        shared.origin,
      );
      const entry = byCleanUrl.get(resolved);
      if (entry?.parts) needed.add(entry.path);
    }
    if (needed.size === 0) return;
    await Promise.all([...needed].map((relPath) => ensureBlobUrl(relPath, { signal: prepSignal })));
  };

  const loadGlb = (url, opts = {}) =>
    loadGlbImpl(url, {
      ...opts,
      fetchFn: scopedFetch,
      resolveUrl: resolveBlobUrl,
      prepareBuffer,
    });

  const scopedFetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const clean = stripQueryHash(rawUrl, shared.origin);
    const entry = byCleanUrl.get(clean);
    if (!entry) return fetchFn(input, init);
    const reqSignal = init.signal || signal;
    const parts = entry.parts
      ? await readSplitFileParts(entry, { fetchFn, signal: reqSignal, limit: shared.limit })
      : [
          await fetchVerifiedBytes(
            entry.url,
            entry.size,
            entry.sha256,
            entry.path,
            fetchFn,
            reqSignal,
          ),
        ];
    return new Response(new Blob(parts, { type: mimeForPath(entry.path) }), {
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
    cleanBlobUrlMap.clear();
    releaseSharedDelivery(deliveryUrl, shared);
  };

  return {
    deliveryUrl,
    inventory,
    ensureBlobUrl,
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
  validateWorldDelivery,
};
