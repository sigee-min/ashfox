const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const repo = process.cwd();
require(path.join(repo, 'scripts/tests/tsRegister')).register();
const { decodePngBytesRgba } = require(
  path.join(repo, 'packages/engine-core/src/audit/raster/pngDecode.ts'),
);

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const buf = Buffer.alloc(12 + data.length);
  buf.writeUInt32BE(data.length, 0);
  buf.write(type, 4, 4, 'ascii');
  data.copy(buf, 8);
  buf.writeUInt32BE(crc32(buf.subarray(4, 8 + data.length)), 8 + data.length);
  return buf;
};
const encodePng = (w, h, rgba) => {
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 4)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (1 + w * 4) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

const outDir = '/tmp/sdf2582-cal/composed';
fs.mkdirSync(outDir, { recursive: true });

const variants = ['parent', 'lift', 'final'];
const GAP = 2;

const composeStrip = (model, kind, crop) => {
  const imgs = variants.map((v) =>
    decodePngBytesRgba(fs.readFileSync(`/tmp/sdf2582-cal/renders/${v}/${model}.png`)),
  );
  const { x: cx, y: cy, w: cw, h: ch } = crop;
  const outW = cw * 3 + GAP * 2;
  const outH = ch;
  const out = new Uint8Array(outW * outH * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 34;
    out[i + 1] = 38;
    out[i + 2] = 46;
    out[i + 3] = 255;
  }
  for (let idx = 0; idx < 3; idx++) {
    const src = imgs[idx];
    const destX0 = idx * (cw + GAP);
    for (let y = 0; y < ch; y++) {
      const sy = cy + y;
      for (let x = 0; x < cw; x++) {
        const sx = cx + x;
        const si = (sy * src.width + sx) * 4;
        const di = (y * outW + (destX0 + x)) * 4;
        out[di] = src.rgba[si];
        out[di + 1] = src.rgba[si + 1];
        out[di + 2] = src.rgba[si + 2];
        out[di + 3] = src.rgba[si + 3];
      }
    }
  }
  const png = encodePng(outW, outH, out);
  const outPath = path.join(outDir, `${model}-${kind}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`wrote ${outPath} (${outW}x${outH}, ${png.length}B)`);
};

composeStrip('clockwork_tram', 'full', { x: 0, y: 0, w: 640, h: 360 });
composeStrip('clockwork_tram', 'enamel-crop', { x: 196, y: 104, w: 256, h: 208 });
composeStrip('phase_console', 'full', { x: 0, y: 0, w: 640, h: 360 });
composeStrip('phase_console', 'crop', { x: 188, y: 44, w: 264, h: 280 });
composeStrip('probe_pilot', 'full', { x: 0, y: 0, w: 640, h: 360 });
composeStrip('probe_pilot', 'crop', { x: 236, y: 112, w: 180, h: 232 });
