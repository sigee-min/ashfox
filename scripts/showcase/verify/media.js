'use strict';

const { unzlibSync } = require('fflate');
const { fail } = require('./shared');

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

const readUint16Le = (bytes, offset, label) => {
  if (offset + 2 > bytes.length) fail(`truncated GIF ${label}`);
  return bytes.readUInt16LE(offset);
};

const skipGifSubBlocks = (bytes, start) => {
  let offset = start;
  while (true) {
    if (offset >= bytes.length) fail('truncated GIF sub-block');
    const length = bytes[offset];
    offset += 1;
    if (length === 0) return offset;
    if (offset + length > bytes.length) fail('truncated GIF sub-block data');
    offset += length;
  }
};

const inspectGif = (bytes, name) => {
  const signature = bytes.subarray(0, 6).toString('ascii');
  if (signature !== 'GIF87a' && signature !== 'GIF89a') {
    fail(`${name} is not GIF87a/GIF89a`);
  }
  const width = readUint16Le(bytes, 6, 'width');
  const height = readUint16Le(bytes, 8, 'height');
  if (bytes.length < 13) fail(`truncated GIF header: ${name}`);
  const packed = bytes[10];
  let offset = 13;
  if ((packed & 0x80) !== 0) offset += 3 * 2 ** ((packed & 0x07) + 1);
  let frameCount = 0;
  let trailer = false;
  while (offset < bytes.length) {
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0x3b) {
      trailer = true;
      break;
    }
    if (marker === 0x21) {
      if (offset >= bytes.length) fail(`truncated GIF extension: ${name}`);
      offset += 1;
      offset = skipGifSubBlocks(bytes, offset);
      continue;
    }
    if (marker !== 0x2c) fail(`invalid GIF block in ${name}`);
    frameCount += 1;
    if (offset + 9 > bytes.length) fail(`truncated GIF image: ${name}`);
    const imagePacked = bytes[offset + 8];
    offset += 9;
    if ((imagePacked & 0x80) !== 0) {
      offset += 3 * 2 ** ((imagePacked & 0x07) + 1);
    }
    if (offset >= bytes.length) fail(`truncated GIF image data: ${name}`);
    offset += 1;
    offset = skipGifSubBlocks(bytes, offset);
  }
  if (!trailer || offset !== bytes.length) fail(`invalid GIF trailer: ${name}`);
  return { width, height, frameCount };
};

const inspectPng = (bytes, name) => {
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.subarray(12, 16).toString('ascii') !== 'IHDR'
  ) {
    fail(`${name} is not a valid PNG header`);
  }
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
};

const paethPredictor = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
};

const filterPredictor = (filter, a, b, c) => {
  if (filter === 1) return a;
  if (filter === 2) return b;
  if (filter === 3) return (a + b) >> 1;
  if (filter === 4) return paethPredictor(a, b, c);
  return 0;
};

const unfilterPngRows = (raw, width, height, bpp) => {
  const rowBytes = width * bpp;
  if (raw.length < height * (rowBytes + 1)) fail('truncated PNG scanlines');
  const out = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const inBase = y * (rowBytes + 1);
    const filter = raw[inBase];
    const outBase = y * rowBytes;
    const hasPrev = y > 0;
    for (let x = 0; x < rowBytes; x += 1) {
      const a = x >= bpp ? out[outBase + x - bpp] : 0;
      const b = hasPrev ? out[outBase - rowBytes + x] : 0;
      const c = x >= bpp && hasPrev ? out[outBase - rowBytes + x - bpp] : 0;
      out[outBase + x] = (raw[inBase + 1 + x] + filterPredictor(filter, a, b, c)) & 0xff;
    }
  }
  return out;
};

const pngChannelBytes = (colorType) => {
  if (colorType === 6) return 4;
  if (colorType === 2) return 3;
  if (colorType === 4) return 2;
  if (colorType === 0 || colorType === 3) return 1;
  return 0;
};

const writeRgbaPixel = (rgba, dst, buf, src, colorType, plte, trns) => {
  if (colorType === 6) {
    rgba[dst] = buf[src];
    rgba[dst + 1] = buf[src + 1];
    rgba[dst + 2] = buf[src + 2];
    rgba[dst + 3] = buf[src + 3];
    return;
  }
  if (colorType === 2) {
    rgba[dst] = buf[src];
    rgba[dst + 1] = buf[src + 1];
    rgba[dst + 2] = buf[src + 2];
    rgba[dst + 3] = 255;
    return;
  }
  if (colorType === 3 && plte) {
    const idx = buf[src];
    rgba[dst] = plte[idx * 3] ?? 0;
    rgba[dst + 1] = plte[idx * 3 + 1] ?? 0;
    rgba[dst + 2] = plte[idx * 3 + 2] ?? 0;
    rgba[dst + 3] = trns && idx < trns.length ? trns[idx] : 255;
    return;
  }
  rgba[dst] = buf[src];
  rgba[dst + 1] = buf[src];
  rgba[dst + 2] = buf[src];
  rgba[dst + 3] = colorType === 4 ? buf[src + 1] : 255;
};

const decodePngRgba = (bytes, name) => {
  const header = inspectPng(bytes, name);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const bpp = pngChannelBytes(colorType);
  if (bitDepth !== 8 || bpp === 0) {
    fail(`${name} uses unsupported PNG format (${bitDepth}bit, colorType=${colorType})`);
  }
  let offset = 8;
  let plte = null;
  let trns = null;
  const idat = [];
  while (offset + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(offset);
    const kind = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const payload = bytes.subarray(offset + 8, offset + 8 + len);
    if (kind === 'PLTE') plte = payload;
    else if (kind === 'tRNS') trns = payload;
    else if (kind === 'IDAT') idat.push(payload);
    else if (kind === 'IEND') break;
    offset += 12 + len;
  }
  const raw = unzlibSync(Buffer.concat(idat));
  const scanlines = unfilterPngRows(raw, header.width, header.height, bpp);
  const rgba = new Uint8Array(header.width * header.height * 4);
  const total = header.width * header.height;
  for (let i = 0; i < total; i += 1) {
    writeRgbaPixel(rgba, i * 4, scanlines, i * bpp, colorType, plte, trns);
  }
  return { width: header.width, height: header.height, rgba };
};

const sampleCornerBackdrop = (rgba, width, height) => {
  const indices = [
    0,
    (width - 1) * 4,
    (height - 1) * width * 4,
    ((height - 1) * width + width - 1) * 4,
  ];
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (const idx of indices) {
    r += rgba[idx];
    g += rgba[idx + 1];
    b += rgba[idx + 2];
    a += rgba[idx + 3];
  }
  return [r * 0.25, g * 0.25, b * 0.25, a * 0.25];
};

const sobelDetailEnergy = (luma, width, height) => {
  if (width < 3 || height < 3) return 0;
  let sum = 0;
  for (let y = 1; y < height - 1; y += 1) {
    const row = y * width;
    for (let x = 1; x < width - 1; x += 1) {
      const i = row + x;
      const gx =
        -luma[i - width - 1] -
        2 * luma[i - 1] -
        luma[i + width - 1] +
        luma[i - width + 1] +
        2 * luma[i + 1] +
        luma[i + width + 1];
      const gy =
        -luma[i - width - 1] -
        2 * luma[i - width] -
        luma[i - width + 1] +
        luma[i + width - 1] +
        2 * luma[i + width] +
        luma[i + width + 1];
      sum += Math.hypot(gx, gy);
    }
  }
  return Number((sum / ((width - 2) * (height - 2))).toFixed(4));
};

const measurePosterMetrics = (pngBytes, posterName) => {
  const { width, height, rgba } = decodePngRgba(pngBytes, posterName);
  const bg = sampleCornerBackdrop(rgba, width, height);
  const transparentBg = bg[3] < 16;
  const total = width * height;
  const luma = new Float32Array(total);
  let fg = 0;
  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const a = rgba[p + 3];
    luma[i] = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const isFg = transparentBg
      ? a > 16
      : Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]) + Math.abs(a - bg[3]) > 16;
    if (isFg) fg += 1;
  }
  return {
    width,
    height,
    detailEnergy: sobelDetailEnergy(luma, width, height),
    foregroundRatio: Number((fg / total).toFixed(4)),
  };
};

const assertVisualMetricsFloor = (entryName, metrics, floors) => {
  if (metrics.foregroundRatio < 0.02) {
    fail(`${entryName} silhouette collapsed (foregroundRatio=${metrics.foregroundRatio})`);
  }
  if (metrics.detailEnergy < 0.005) {
    fail(`${entryName} detail energy collapsed (detailEnergy=${metrics.detailEnergy})`);
  }
  const prev = floors.get(entryName);
  if (typeof prev?.detailEnergy === 'number' && metrics.detailEnergy < prev.detailEnergy * 0.8) {
    fail(
      `${entryName} detailEnergy ${metrics.detailEnergy} dropped > 20% below floor ${prev.detailEnergy}`,
    );
  }
  if (
    typeof prev?.foregroundRatio === 'number' &&
    metrics.foregroundRatio < prev.foregroundRatio * 0.5
  ) {
    fail(
      `${entryName} silhouette collapsed: foregroundRatio=${metrics.foregroundRatio} vs floor=${prev.foregroundRatio}`,
    );
  }
};

module.exports = Object.freeze({
  assertVisualMetricsFloor,
  decodePngRgba,
  inspectGif,
  measurePosterMetrics,
});
