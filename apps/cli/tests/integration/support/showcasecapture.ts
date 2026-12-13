import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { checkWorldQuantAndDraws } from '../../../../../packages/engine-core/src/audit/world/chunkPerf';
import { checkChunkDrawBudget } from '../../../../../packages/engine-core/src/audit/world/drawBudget';
import { verifyChunkBytes } from './graphics';
import { SHOWCASE, roundRobinPart, showcaseWorldFiles } from './showcaseslice';
import { captureWorldFrames, declaredWorldShot, type WorldShot } from './worldcapture';

const countSourceFiles = (dir: string): number => {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) count++;
    else if (
      dir !== SHOWCASE ||
      !['dist', '.ashfox-cache', '.ashfox-cache-domains'].includes(entry.name)
    ) {
      count += countSourceFiles(path.join(dir, entry.name));
    }
  }
  return count;
};

const verifyFrame = (bytes: Buffer, shot: WorldShot, label: string) => {
  const image = decodePngBytesRgba(bytes);
  assert.ok(image, label);
  assert.equal(image.width, shot.width, label);
  assert.equal(image.height, shot.height, label);
  const { rgba } = image;
  let min = 255;
  let max = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue;
    const value = (rgba[i]! + rgba[i + 1]! + rgba[i + 2]!) / 3;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  assert.ok(max - min > 10, label + ' is blank or nearly uniform');
};

// Bound software rasterization on the standard partition while keeping both camera poses.
const captureSize = (shot: WorldShot, maxEdge?: number): WorldShot => {
  const edge = Math.max(shot.width, shot.height);
  if (!maxEdge || edge <= maxEdge) return shot;
  const scale = maxEdge / edge;
  return {
    ...shot,
    width: Math.max(1, Math.round(shot.width * scale)),
    height: Math.max(1, Math.round(shot.height * scale)),
  };
};

const captureFile = async (file: string, maxEdge?: number) => {
  const names = ['vista', 'crossing'];
  const shots: WorldShot[] = [];
  const frames = await captureWorldFrames(
    file,
    (prepared) => {
      assert.equal(prepared.product?.kind, 'world');
      const { world, bundle } = prepared.product;
      assert.equal(bundle.chunks.length, world.heightfield.chunksPerAxis ** 2, file);
      for (const chunk of bundle.chunks) verifyChunkBytes(chunk.glbBytes.byteLength);
      for (const { gate } of [
        checkChunkDrawBudget(world, bundle),
        checkWorldQuantAndDraws(bundle),
      ]) {
        assert.ok(gate.passed, file + ' ' + gate.message);
      }
      for (const name of names) shots.push(captureSize(declaredWorldShot(prepared, name), maxEdge));
      return shots;
    },
    { auditGraphics: true },
  );
  assert.equal(frames.length, names.length);
  frames.forEach((frame, i) => verifyFrame(frame, shots[i]!, file + ' ' + names[i]));
  assert.ok(!frames[0]!.equals(frames[1]!), file + ' returned identical camera frames');
};

export const captureShowcaseWorld = async (
  index: number,
  total: number,
  maxEdge?: number,
): Promise<void> => {
  const count = countSourceFiles(SHOWCASE);
  assert.ok(count < 512, `Showcase has ${count} files, expected fewer than 512`);
  const files = roundRobinPart(showcaseWorldFiles(), index, total);
  assert.ok(files.length, 'Empty showcase capture partition ' + index);
  for (const file of files) await captureFile(file, maxEdge);
};
