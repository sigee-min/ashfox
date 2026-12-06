'use strict';

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

/** Pure host-independent base64 encoder for canonical binary payloads. */
const encodeBase64Bytes = (bytes) => {
  const parts = [];
  let block = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    block +=
      BASE64_ALPHABET[(triple >> 18) & 0x3f] +
      BASE64_ALPHABET[(triple >> 12) & 0x3f] +
      (has1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : '=') +
      (has2 ? BASE64_ALPHABET[triple & 0x3f] : '=');
    if (block.length >= 4096) {
      parts.push(block);
      block = '';
    }
  }
  if (block.length > 0) parts.push(block);
  return parts.join('');
};

const decodeB64Char = (clean, index, allowPad) => {
  if (allowPad && clean[index] === '=') return 0;
  const val = BASE64_LOOKUP[clean.charCodeAt(index)];
  return val === undefined ? -1 : val;
};

/** Pure host-independent base64 decoder for canonical binary payloads. */
const decodeBase64Bytes = (encoded) => {
  const clean = encoded.replace(/\s+/g, '');
  if (clean.length % 4 !== 0) throw new Error('Invalid base64 payload length.');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - pad);
  let outPos = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = decodeB64Char(clean, i, false);
    const c1 = decodeB64Char(clean, i + 1, false);
    const c2 = decodeB64Char(clean, i + 2, true);
    const c3 = decodeB64Char(clean, i + 3, true);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) throw new Error('Invalid base64 character.');
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outPos++] = (triple >> 16) & 0xff;
    if (outPos < out.length) out[outPos++] = (triple >> 8) & 0xff;
    if (outPos < out.length) out[outPos++] = triple & 0xff;
  }
  return out;
};

const DETERMINISTIC_ZIP_MTIME = new Date('1980-01-01T00:00:00.000Z');

/** Builds lexicographically sorted fflate ZIP entries pinned to a fixed UTC mtime. */
const deterministicZipEntries = (entries, compareText, options = {}) => {
  const meta = {
    ...(options.level !== undefined ? { level: options.level } : {}),
    mtime: DETERMINISTIC_ZIP_MTIME,
    ...(options.os !== undefined ? { os: options.os } : {}),
    ...(options.attrs !== undefined ? { attrs: options.attrs } : {}),
  };
  const sorted = [...entries].sort((a, b) => compareText(a[0], b[0]));
  return Object.fromEntries(
    sorted.map(([entryPath, data]) => [
      entryPath,
      [data instanceof Uint8Array ? data : new Uint8Array(data), meta],
    ]),
  );
};

/** Serializes JSON cleanly, compacting typed-array byte buffers into tagged base64 payloads. */
const encodeTransportJson = (value) =>
  JSON.stringify(value, function encodeTransportValue(key, item) {
    const raw = this && typeof this === 'object' ? this[key] : item;
    if (raw instanceof Uint8Array) return { __ashfoxUint8: encodeBase64Bytes(raw) };
    return item;
  });

const revivePlainBytes = (raw, length) => {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = Number(raw[i] ?? 0);
  return out;
};

/** Revives Uint8Array, tagged/raw base64, arrays, or numeric-keyed JSON objects into bytes. */
const reviveTransportBytes = (raw, expectedLength) => {
  if (raw instanceof Uint8Array) {
    if (expectedLength === undefined || raw.byteLength === expectedLength) return raw;
    const out = new Uint8Array(expectedLength);
    out.set(raw.subarray(0, expectedLength));
    return out;
  }
  if (typeof raw === 'string') return decodeBase64Bytes(raw);
  if (raw && typeof raw === 'object') {
    if (typeof raw.__ashfoxUint8 === 'string') return decodeBase64Bytes(raw.__ashfoxUint8);
    const len = expectedLength ?? (Array.isArray(raw) ? raw.length : Object.keys(raw).length);
    return revivePlainBytes(raw, len);
  }
  throw new Error('Expected binary raster bytes or serialized byte payload.');
};

module.exports = {
  DETERMINISTIC_ZIP_MTIME,
  decodeBase64Bytes,
  deterministicZipEntries,
  encodeBase64Bytes,
  encodeTransportJson,
  reviveTransportBytes,
};
