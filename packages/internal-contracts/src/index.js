'use strict';
const { ashfoxNumberRatio, exactDecimalParts } = require('./exact');

const {
  ASHFOX_LANGUAGE_KEYWORDS,
  ASHFOX_TOP_KINDS,
  ASHFOX_UNIT_SUFFIXES,
} = require('./languageTokens');
const {
  createLineTable,
  positionInLineTable,
  sourceSpanFromLineTable,
  spanInLineTable,
} = require('./lineTable');
const {
  NUMERIC_DESIGN_BUILTINS,
  evalDesignBuiltinCall,
  evalDesignMember,
  compareDesignNums,
  makeDesignNumber,
} = require('./designBuiltins');
const {
  DECLARED_DESIGN_UNITS,
  DESIGN_UNIT_TO_SHORT,
  SHORT_TO_DESIGN_UNIT,
  coerceDesignExprUnit,
  designValueToAst,
  evalDesignExpr,
  resolveCrossModuleDesigns,
  resolveDesignFields,
  verifyDesignChecks,
} = require('./designExpr');
const {
  readAshfoxIdent,
  readAshfoxString,
  readAshfoxUnitSuffix,
  skipAshfoxSpace,
} = require('./lexical');
const { parseDesignExpr } = require('./designParse');
const {
  blockSchema,
  loweredBlock,
  createLiteralReader,
  literalExpression,
  createDeclarationReader,
} = require('./declSchema');
const { crc32 } = require('./crc32');
const { forEachPixelFontDot } = require('./pixelFont');
const { MIME_BY_EXT, escapeHtml, mimeTypeForPath } = require('./http');
const { computeWaveformBars, normalizeWaveformPeaks, renderWaveformSvg } = require('./waveform');
const { DOCS_TOPICS, DOCS_TOPIC_IDS, findDocsTopic } = require('./docsTopics');
const { SKILL_INSTALL_TARGETS } = require('./skillTargets');
const {
  DETERMINISTIC_ZIP_MTIME,
  decodeBase64Bytes,
  deterministicZipEntries: buildDeterministicZipEntries,
  encodeBase64Bytes,
  encodeTransportJson,
  reviveTransportBytes,
} = require('./binary');

/** Current-only serialized schema authorities. Historical internal registries,
 * generic version lookup, and unused routing versions are deliberately absent. */
const PROJECT_DOCUMENT_SCHEMA_VERSION = 1;
const EXPORT_BUNDLE_SCHEMA_VERSION = 2;
const SKILL_RELEASE_DESCRIPTOR_SCHEMA_VERSION = 1;

const isClosedContractRecord = (value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if ('toJSON' in value) return false;
    return Reflect.ownKeys(value).every((key) => {
      if (typeof key !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return (
        descriptor !== undefined &&
        descriptor.enumerable === true &&
        Object.prototype.hasOwnProperty.call(descriptor, 'value')
      );
    });
  } catch (_error) {
    return false;
  }
};

const isDenseContractArray = (value, expectedLength) => {
  try {
    if (!Array.isArray(value)) return false;
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    if ('toJSON' in value) return false;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (
      !lengthDescriptor ||
      !Object.prototype.hasOwnProperty.call(lengthDescriptor, 'value') ||
      !Number.isSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 0 ||
      (expectedLength !== undefined && lengthDescriptor.value !== expectedLength)
    ) {
      return false;
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length !== lengthDescriptor.value + 1) return false;
    for (const key of keys) {
      if (typeof key !== 'string') return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
        return false;
      }
      if (key === 'length') {
        if (descriptor.enumerable) return false;
        continue;
      }
      const index = Number(key);
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= lengthDescriptor.value ||
        String(index) !== key ||
        !descriptor.enumerable
      ) {
        return false;
      }
    }
    return true;
  } catch (_error) {
    return false;
  }
};

const hasExactContractKeys = (value, keys) => {
  try {
    const actual = Reflect.ownKeys(value);
    return (
      actual.length === keys.size && actual.every((key) => typeof key === 'string' && keys.has(key))
    );
  } catch (_error) {
    return false;
  }
};

const isCanonicalIsoDate = (value) => {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
};

const isNonEmptyContractText = (value) =>
  typeof value === 'string' && value.length > 0 && value.trim() === value;

const isUniqueContractTextArray = (value) =>
  (() => {
    if (!isDenseContractArray(value)) return false;
    const seen = new Set();
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      if (!isNonEmptyContractText(entry) || seen.has(entry)) return false;
      seen.add(entry);
    }
    return true;
  })();

const countUtf8Bytes = (value, maxBytes = Number.POSITIVE_INFINITY) => {
  if (value.length > maxBytes) return value.length;
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x7f) {
      bytes += 1;
    } else if (codeUnit <= 0x7ff) {
      bytes += 2;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return bytes;
  }
  return bytes;
};

const utf8ContractByteLength = (value, maxBytes = Number.POSITIVE_INFINITY) =>
  countUtf8Bytes(value, maxBytes);

const exceedsUtf8ByteLimit = (value, maxBytes) => countUtf8Bytes(value, maxBytes) > maxBytes;

const DEFAULT_AUDIT_THRESHOLD = 75;

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const encodeUtf8 = (value) => UTF8_ENCODER.encode(value);
const decodeUtf8 = (bytes) => UTF8_DECODER.decode(bytes);

const align4 = (value) => (value + 3) & ~3;
const clamp = (value, min, max) => (value < min ? min : value > max ? max : value);
const clamp01 = (value) => Math.max(0, Math.min(1, value));
const clampByte = (value) => Math.max(0, Math.min(255, Math.round(value)));
const modInt = (value, modulus) => ((value % modulus) + modulus) % modulus;
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep01 = (t) => t * t * (3 - 2 * t);
const smoothstep = (edge0, edge1, x) => {
  const t = clamp01((x - edge0) / (edge1 - edge0 || 1e-6));
  return smoothstep01(t);
};
const applyEasing = (t, easing = 'linear', snapMode = 'step') => {
  const u = clamp01(t);
  if (easing === 'ease_in') return u * u;
  if (easing === 'ease_out') return 1 - (1 - u) * (1 - u);
  if (easing === 'ease_in_out' || easing === 'smooth') return smoothstep01(u);
  if (easing === 'snap') return snapMode === 'power' ? Math.pow(u, 0.38) : u < 1 ? 0 : 1;
  return u;
};
const srgbChannelToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearChannelToSrgb = (c) => {
  const v = clamp01(c);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
};
const FNV1A_OFFSET = 2166136261;
const FNV1A_PRIME = 16777619;
const fnv1a32 = (input, seed = FNV1A_OFFSET) => {
  let hash = seed >>> 0;
  if (typeof input === 'string') {
    for (let i = 0; i < input.length; i += 1) {
      hash = Math.imul(hash ^ input.charCodeAt(i), FNV1A_PRIME) >>> 0;
    }
    return hash;
  }
  for (let i = 0; i < input.length; i += 1) {
    hash = Math.imul(hash ^ input[i], FNV1A_PRIME) >>> 0;
  }
  return hash;
};
const assertClosedKeys = (record, allowed, pathOrOnUnknown = 'record') => {
  const allowedSet = allowed instanceof Set ? allowed : new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      if (typeof pathOrOnUnknown === 'function') pathOrOnUnknown(key, allowedSet);
      throw new Error(`Unknown key "${key}" at ${pathOrOnUnknown}.`);
    }
  }
};
const nextPow2 = (value, minSize = 1, maxSize = Number.POSITIVE_INFINITY) => {
  let size = minSize;
  while (size < value && size < maxSize) size *= 2;
  return size;
};
const ramp = (value, low, high) =>
  high <= low ? (value >= high ? 1 : 0) : clamp01((value - low) / (high - low));
const round2 = (value) => Math.round(value * 100) / 100;
const round4 = (value) => Math.round(value * 10000) / 10000;

const auditSubmetric = (id, label, ratio, maxScore, value, target, detail) => ({
  id,
  label,
  score: round2(clamp01(ratio) * maxScore),
  maxScore,
  value: round4(value),
  target,
  detail,
});

const gradeForAudit = (allGates, score, passed, threshold = DEFAULT_AUDIT_THRESHOLD) => {
  if (!allGates || score < 50) return 'fail';
  if (!passed || score < threshold) return 'needs_work';
  return score >= 85 ? 'excellent' : 'pass';
};

const rankTopAuditDeductions = (gateDeductions, pillarDeductions, limit = 5) => {
  const sorted = [...pillarDeductions].sort(
    (left, right) =>
      right.lostPoints - left.lostPoints || compareText(left.metricId, right.metricId),
  );
  return [...gateDeductions, ...sorted].slice(0, limit);
};

// Three diagonal bands keep the previous two rows available for adjacent transpositions.
const damerauLevenshtein = (left, right, limit = Math.max(left.length, right.length)) => {
  if (left === right) return 0;
  const width = Math.min(Math.floor(limit), Math.max(left.length, right.length));
  const outside = width + 1;
  if (Math.abs(left.length - right.length) > width) return outside;
  if (right.length > left.length) return damerauLevenshtein(right, left, width);
  const size = Math.min(right.length + 1, 2 * width + 1);
  const rows = Array.from({ length: 3 }, () => new Uint32Array(size));
  const start = (i) => Math.max(0, i - width);
  const get = (i, j) => (Math.abs(i - j) > width ? outside : rows[i % 3][j - start(i)]);
  for (let j = 0; j <= Math.min(width, right.length); j++) rows[0][j] = j;
  for (let i = 1; i <= left.length; i++) {
    const row = rows[i % 3];
    if (i <= width) row[0] = i;
    const end = Math.min(right.length, i + width);
    for (let j = Math.max(1, start(i)); j <= end; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      let best = Math.min(get(i - 1, j) + 1, get(i, j - 1) + 1, get(i - 1, j - 1) + cost);
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1])
        best = Math.min(best, get(i - 2, j - 2) + 1);
      row[j - start(i)] = best;
    }
  }
  return get(left.length, right.length);
};

const toSnakeCaseTrap = (raw) => {
  if (!raw || (!raw.includes('-') && !/[A-Z]/.test(raw))) return null;
  const converted = raw
    .replace(/-/g, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return converted && converted !== raw ? converted : null;
};

const suggestClosest = (input, candidates, maxDistance = 2) => {
  if (!input) return null;
  const list = [...new Set(candidates)].filter(Boolean).sort(compareText);
  if (list.length === 0) return null;
  const trapped = toSnakeCaseTrap(input);
  if (trapped !== null) {
    const exactTrap = list.find((candidate) => candidate.toLowerCase() === trapped);
    if (exactTrap !== undefined) return exactTrap;
  }
  const probe = (trapped ?? input).toLowerCase();
  const rawLower = input.toLowerCase();
  let best = null;
  let bestDistance = maxDistance + 1;
  for (const candidate of list) {
    const candLower = candidate.toLowerCase();
    const limit = Math.min(Math.floor(maxDistance), bestDistance - 1);
    const distanceTo = (word) =>
      Math.abs(word.length - candLower.length) > limit
        ? Infinity
        : damerauLevenshtein(word, candLower, limit);
    const distance =
      probe === rawLower ? distanceTo(probe) : Math.min(distanceTo(probe), distanceTo(rawLower));
    if (distance === 0) return candidate;
    if (distance <= maxDistance && distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
};

const deterministicZipEntries = (entries, options) =>
  buildDeterministicZipEntries(entries, compareText, options);

const readDeclaration = createDeclarationReader(damerauLevenshtein);

module.exports = {
  DETERMINISTIC_ZIP_MTIME,
  ASHFOX_LANGUAGE_KEYWORDS,
  ASHFOX_TOP_KINDS,
  ASHFOX_UNIT_SUFFIXES,
  DECLARED_DESIGN_UNITS,
  DESIGN_UNIT_TO_SHORT,
  DOCS_TOPIC_IDS,
  DOCS_TOPICS,
  MIME_BY_EXT,
  NUMERIC_DESIGN_BUILTINS,
  SHORT_TO_DESIGN_UNIT,
  align4,
  applyEasing,
  assertClosedKeys,
  auditSubmetric,
  clamp,
  clamp01,
  clampByte,
  coerceDesignExprUnit,
  compareText,
  computeWaveformBars,
  crc32,
  createLineTable,
  damerauLevenshtein,
  decodeBase64Bytes,
  decodeUtf8,
  DEFAULT_AUDIT_THRESHOLD,
  designValueToAst,
  deterministicZipEntries,
  encodeBase64Bytes,
  encodeTransportJson,
  encodeUtf8,
  escapeHtml,
  evalDesignBuiltinCall,
  evalDesignExpr,
  evalDesignMember,
  exceedsUtf8ByteLimit,
  EXPORT_BUNDLE_SCHEMA_VERSION,
  findDocsTopic,
  forEachPixelFontDot,
  FNV1A_OFFSET,
  FNV1A_PRIME,
  fnv1a32,
  gradeForAudit,
  hasExactContractKeys,
  isCanonicalIsoDate,
  isClosedContractRecord,
  isDenseContractArray,
  isNonEmptyContractText,
  isUniqueContractTextArray,
  lerp,
  linearChannelToSrgb,
  exactDecimalParts,
  ashfoxNumberRatio,
  compareDesignNums,
  makeDesignNumber,
  mimeTypeForPath,
  modInt,
  nextPow2,
  normalizeWaveformPeaks,
  parseDesignExpr,
  positionInLineTable,
  PROJECT_DOCUMENT_SCHEMA_VERSION,
  ramp,
  rankTopAuditDeductions,
  readAshfoxIdent,
  readAshfoxString,
  readAshfoxUnitSuffix,
  readDeclaration,
  blockSchema,
  loweredBlock,
  readLiteral: createLiteralReader(readDeclaration),
  literalExpression,
  renderWaveformSvg,
  resolveCrossModuleDesigns,
  resolveDesignFields,
  reviveTransportBytes,
  round2,
  round4,
  SKILL_INSTALL_TARGETS,
  SKILL_RELEASE_DESCRIPTOR_SCHEMA_VERSION,
  skipAshfoxSpace,
  smoothstep,
  smoothstep01,
  sourceSpanFromLineTable,
  spanInLineTable,
  srgbChannelToLinear,
  suggestClosest,
  toSnakeCaseTrap,
  utf8ContractByteLength,
  verifyDesignChecks,
};
