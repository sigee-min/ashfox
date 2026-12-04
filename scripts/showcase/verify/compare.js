'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { encodeRgbaBufferPng } = require('./engine');
const { decodePngRgba } = require('./media');
const { EXPECTED_SELECTORS, SHOWCASE_PATH, fail, relativePath, requireBytes } = require('./shared');

const DIVIDER_PX = 6;

const fillBackdrop = (rgba, width, height) => {
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    rgba[p] = 14;
    rgba[p + 1] = 17;
    rgba[p + 2] = 22;
    rgba[p + 3] = 255;
  }
};

const blitImage = (dst, dstW, src, dx, dy) => {
  for (let y = 0; y < src.height; y += 1) {
    const srcStart = y * src.width * 4;
    const dstStart = ((dy + y) * dstW + dx) * 4;
    dst.set(src.rgba.subarray(srcStart, srcStart + src.width * 4), dstStart);
  }
};

const stitchSideBySideRow = (images) => {
  const width = images.reduce((sum, img) => sum + img.width, 0) + DIVIDER_PX * (images.length - 1);
  const height = Math.max(...images.map((img) => img.height));
  const rgba = new Uint8Array(width * height * 4);
  fillBackdrop(rgba, width, height);
  let x = 0;
  for (const img of images) {
    blitImage(rgba, width, img, x, 0);
    x += img.width + DIVIDER_PX;
  }
  return { width, height, rgba };
};

const stitchContactSheet = (rows) => {
  const width = Math.max(...rows.map((row) => row.width));
  const height = rows.reduce((sum, row) => sum + row.height, 0) + DIVIDER_PX * (rows.length - 1);
  const rgba = new Uint8Array(width * height * 4);
  fillBackdrop(rgba, width, height);
  let y = 0;
  for (const row of rows) {
    blitImage(rgba, width, row, 0, y);
    y += row.height + DIVIDER_PX;
  }
  return { width, height, rgba };
};

const runCompare = (args) => {
  if (args.length < 2) {
    fail('usage: node scripts/showcase/verify.js --compare <beforeDir> [<midDir> ...] <outDir>');
  }
  const outDir = path.resolve(args[args.length - 1]);
  const rawDirs = args.slice(0, -1).map((dir) => path.resolve(dir));
  const sourceDirs = rawDirs.length === 1 ? [rawDirs[0], SHOWCASE_PATH] : rawDirs;
  fs.mkdirSync(outDir, { recursive: true });
  const rows = [];
  for (const selector of EXPECTED_SELECTORS) {
    const poster = `${selector.slug}-poster.png`;
    const panels = sourceDirs.map((dir) => {
      const target = path.join(dir, poster);
      return decodePngRgba(requireBytes(target, `compare poster ${target}`), poster);
    });
    const row = stitchSideBySideRow(panels);
    rows.push(row);
    const outFile = path.join(outDir, `${selector.slug}-compare.png`);
    fs.writeFileSync(outFile, encodeRgbaBufferPng(row.rgba, row.width, row.height));
  }
  const sheet = stitchContactSheet(rows);
  const sheetPath = path.join(outDir, 'comparison-sheet.png');
  fs.writeFileSync(sheetPath, encodeRgbaBufferPng(sheet.rgba, sheet.width, sheet.height));
  console.log(`showcase comparison written (${sourceDirs.length}-way): ${relativePath(outDir)}`);
};

module.exports = Object.freeze({ runCompare });
