import assert from 'node:assert/strict';
import type { CubeFace, TextureAsset } from '../../src';
import type { TextureCanvasDetail } from '../../src/model';
import type { AuditSceneGeometry } from '../../src/audit/model/geometry';
import { analyzeRasterStats } from '../../src/audit/raster/rasterStats';
import { createSceneProject } from '../helpers';

// An 8x8 confetti chart painted on a large flat opaque atlas. Only the chart is
// face-mapped, so the noise rate must describe the chart, not the padding.
const details: TextureCanvasDetail[] = [];
for (let y = 0; y < 8; y += 1) {
  for (let x = 0; x < 8; x += 1) {
    details.push({
      id: `px-${x}-${y}`,
      color: (x + y) % 2 === 0 ? '#ffffff' : '#000000',
      alpha: 255,
      x,
      y,
      width: 1,
      height: 1,
    });
  }
}
const base = createSceneProject().textures['texture-base']!;
const texture: TextureAsset = {
  ...base,
  id: 'tex',
  width: 64,
  height: 64,
  raster: { background: '#808080', backgroundAlpha: 255, canvasDetails: details },
};
const face: CubeFace = { enabled: true, textureId: 'tex', uv: [0, 0, 8, 8], rotation: 0 };
const scene: AuditSceneGeometry = {
  visibleNodeIds: new Set(['plate']),
  obbs: [],
  enabledFaces: [
    {
      nodeId: 'plate',
      direction: 'north',
      face,
      worldWidth: 8,
      worldHeight: 8,
      isTop: false,
      isBottom: false,
    },
  ],
  worldMin: [0, 0, 0],
  worldMax: [8, 8, 8],
  boneCount: 0,
  maxBoneDepth: 0,
  hasOrphanEmptyBones: false,
};

const stats = analyzeRasterStats(scene, { tex: texture });
assert.ok(
  stats.isolatedNoiseRate > 0.9,
  `face-mapped confetti must read as noise, got ${stats.isolatedNoiseRate}`,
);
assert.deepEqual(stats.noisyTextureIds, ['tex']);
