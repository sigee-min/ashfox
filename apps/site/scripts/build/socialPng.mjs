import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const pngChunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
};

const paintPixel = (row, x, y, width, height, accent) => {
  const off = 1 + x * 3;
  const border = x < 24 || x >= width - 24 || y < 24 || y >= height - 24;
  const grid = x % 48 === 0 || y % 48 === 0;
  const stripe = y >= 480 && y < 488 && x >= 88 && x < 420;
  const mark = Math.abs(x - 1010) + Math.abs(y - 315) < 92;
  if (stripe || mark) {
    row[off] = accent[0];
    row[off + 1] = accent[1];
    row[off + 2] = accent[2];
    return;
  }
  const boost = border ? -4 : grid ? 6 : 0;
  row[off] = 16 + boost;
  row[off + 1] = 22 + boost;
  row[off + 2] = 30 + boost;
};

/** Generates a deterministic 1200x630 PNG social card purely from code. */
export const buildSocialCardPng = (kind = 'landing') => {
  const [width, height] = [1200, 630];
  const accent = kind === 'docs' ? [98, 182, 203] : [230, 154, 67];
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = raw.subarray(y * stride, (y + 1) * stride);
    row[0] = 0;
    for (let x = 0; x < width; x += 1) paintPixel(row, x, y, width, height, accent);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};
