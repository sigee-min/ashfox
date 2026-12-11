import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import type { LookQualityTier } from '../../../../library/sdk/spec/look';
import {
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
} from '../../../../library/sdk/three/adapters/v185';
import { mockRenderer, targetBytes } from '../support/csmrenderer';
import { baseAtmosphere } from '../support/worldatmo';

// Epic #686 limits at the two reference display sizes.
const tiers = [
  ['ultra', 4, 0.5, 5, 256],
  ['high', 4, 0.5, 4, 160],
  ['balanced', 2, 0.25, 3, 96],
  ['mobile', 0, 0, 2, 48],
] as const;

function renderPostFixture(quality: LookQualityTier, width: number, height: number) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const mock = mockRenderer(scene, width, height);
  const renderer = mock.renderer;
  const draws: { name: string; target: THREE.WebGLRenderTarget | null }[] = [];
  const draw = renderer.render.bind(renderer);
  renderer.render = (s, c) => {
    const mesh = s.children[0];
    const name = mesh instanceof THREE.Mesh ? mesh.material.name : 'scene';
    draws.push({ name, target: renderer.getRenderTarget() });
    draw(s, c);
  };
  const post = createAshfoxWorldPost(renderer, scene, { quality });
  post.setEnabled(true);
  assert.equal(post.render(camera), true);
  return { ...mock, post, camera, draws };
}

function testTierGraphs(): void {
  for (const [quality, samples, aoScale, levels, limit] of tiers) {
    for (const [width, height] of [
      [1920, 1080],
      [2560, 1440],
    ] as const) {
      const { post, draws, targets, camera } = renderPostFixture(quality, width, height);
      const source = draws[0]!.target!;
      assert.equal(source.samples, samples);
      assert.equal(source.texture.type, THREE.HalfFloatType);
      assert.ok(source.depthTexture instanceof THREE.DepthTexture);
      const ao = draws.find(({ name }) => name === 'AshfoxWorldGtao')?.target;
      if (aoScale) {
        assert.deepEqual(
          [ao?.width, ao?.height],
          [Math.floor(source.width * aoScale), Math.floor(source.height * aoScale)],
        );
      } else assert.equal(ao, undefined);
      assert.deepEqual(
        draws.map(({ name }) => name),
        [
          'scene',
          ...(aoScale ? ['AshfoxWorldGtao'] : []),
          'AshfoxBloomPrefilter',
          ...Array(levels - 1).fill('AshfoxBloomDownsample'),
          ...Array(levels - 1 + Number(aoScale > 0)).fill('AshfoxBloomUpsample'),
          'AshfoxWorldGradeShader',
        ],
      );
      assert.equal(draws.at(-1)?.target, null);
      const bloom = draws.filter(({ name }) => /Bloom(?:Prefilter|Downsample)/.test(name));
      bloom.forEach(({ target }, level) => {
        assert.equal(target?.width, Math.floor(source.width / 2 ** (level + 2)));
        assert.equal(target?.height, Math.floor(source.height / 2 ** (level + 2)));
        assert.equal(target?.depthBuffer, false);
      });
      assert.equal(targets.size, 1 + levels + Number(aoScale > 0));
      assert.ok(
        [...targets].reduce((sum, target) => sum + targetBytes(target), 0) < limit * 1024 ** 2,
      );
      post.render(camera);
      assert.equal(targets.size, 1 + levels + Number(aoScale > 0));
      post.dispose();
      assert.equal(targets.size, 0);
    }
  }
}

function readGradeMidpoint(texture: THREE.Data3DTexture): number {
  const { data, width, height, depth } = texture.image;
  assert.ok(data instanceof Uint16Array);
  assert.equal(texture.minFilter, THREE.LinearFilter);
  assert.equal(texture.type, THREE.HalfFloatType);
  assert.equal(width, height);
  assert.equal(width, depth);
  const axis = Math.floor(width / 2);
  return THREE.DataUtils.fromHalfFloat(data[4 * axis * (1 + width + width * height)]!);
}

function testRenderFailure(): void {
  const scene = new THREE.Scene();
  const { renderer, targets } = mockRenderer(scene, 128, 64);
  const post = createAshfoxWorldPost(renderer, scene, { quality: 'balanced' });
  const camera = new THREE.PerspectiveCamera();
  const submit = renderer.render.bind(renderer);
  renderer.render = (s, c) => {
    const mesh = s.children[0];
    if (s !== scene && mesh instanceof THREE.Mesh && mesh.material.name === 'AshfoxWorldGtao') {
      throw Error('GTAO draw failed');
    }
    submit(s, c);
  };
  const restoreTarget = new THREE.WebGLRenderTarget();
  renderer.setRenderTarget(restoreTarget);
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.autoClear = false;
  post.setEnabled(true);
  assert.throws(() => post.render(camera), /GTAO draw failed/);
  assert.equal(renderer.getRenderTarget(), restoreTarget);
  assert.equal(renderer.autoClear, false);
  assert.equal(renderer.toneMapping, THREE.NeutralToneMapping);
  assert.equal(camera.layers.mask, 1);
  post.dispose();
  restoreTarget.dispose();
  assert.equal(targets.size, 0);
}

function authoredAtmosphere(threshold: number, contrast: number, saturation: number, ev: number) {
  return baseAtmosphere({
    bloom: { threshold, intensity: 0.3 },
    grade: { warmRgb: [255, 230, 180], coolRgb: [190, 200, 255], contrast, saturation },
    exposureEv: ev,
  });
}

function testAuthoredLook(): void {
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  const atmo = createAshfoxWorldAtmosphere(scene);
  const { renderer } = mockRenderer(scene, 128, 64);
  const post = createAshfoxWorldPost(renderer, scene, { quality: 'balanced' });
  const camera = new THREE.PerspectiveCamera();
  const submit = renderer.render.bind(renderer);
  const thresholds: number[] = [];
  const exposures: number[] = [];
  const midpoints: number[] = [];
  const versions: number[] = [];
  let lut: THREE.Data3DTexture | undefined;
  renderer.render = (s, c) => {
    const mesh = s.children[0];
    if (s !== scene && mesh instanceof THREE.Mesh) {
      const { name, uniforms } = mesh.material;
      if (name === 'AshfoxBloomPrefilter') thresholds.push(uniforms.uBloomThreshold.value);
      if (name === 'AshfoxWorldGradeShader') {
        const texture = uniforms.tGradeLut.value;
        assert.ok(texture instanceof THREE.Data3DTexture);
        lut ??= texture;
        assert.equal(texture, lut);
        exposures.push(uniforms.uExposure.value);
        midpoints.push(readGradeMidpoint(texture));
        versions.push(texture.version);
      }
    }
    submit(s, c);
  };
  post.setEnabled(true);
  for (const [threshold, contrast, saturation, ev] of [
    [0.62, 1.05, 1.2, -1],
    [2, 0.9, 0.8, 1],
  ] as const) {
    root.userData.worldMeta = {
      atmosphere: authoredAtmosphere(threshold, contrast, saturation, ev),
    };
    atmo.attach(root);
    atmo.setEnabled(true);
    post.render(camera);
    post.render(camera);
  }
  assert.deepEqual(thresholds, [0.62, 0.62, 2, 2]);
  assert.deepEqual(exposures, [0.5, 0.5, 2, 2]);
  assert.deepEqual(versions, [1, 1, 2, 2]);
  assert.equal(midpoints[0], midpoints[1]);
  assert.equal(midpoints[2], midpoints[3]);
  assert.notEqual(midpoints[0], midpoints[2]);
  let lutDisposed = false;
  assert.ok(lut);
  lut.addEventListener('dispose', () => (lutDisposed = true));
  atmo.dispose();
  post.dispose();
  assert.ok(lutDisposed);
}

function testRetiredTuning(): void {
  const repo = path.resolve(__dirname, '../../../..');
  const adoption = JSON.parse(
    fs.readFileSync(path.join(repo, 'library/sdk/spec/adoption.json'), 'utf8'),
  );
  const staged = {
    unity: { issue: 696, prefix: 'STAGED_UNITY_POST_' },
    godot: { issue: 697, prefix: 'STAGED_GODOT_POST_' },
  };
  assert.deepEqual(adoption.stagedEmitterConstants, staged);
  const retired =
    /\b(?:bloomStrength|bloomRadius|bloomThreshold|gradeVibrance|gradeContrast|gradeShadowTint|gradeHighlightTint|gradeVignette|acesExposure|WORLD_GRADE_SHADER_SPEC)\b/;
  for (const base of ['library/sdk', 'packages/engine-core/src']) {
    for (const entry of fs.readdirSync(path.join(repo, base), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || entry.name.endsWith('.json')) continue;
      const file = path.join(entry.parentPath, entry.name);
      const source = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(source, retired, path.relative(repo, file));
      for (const [engine, { prefix }] of Object.entries(staged)) {
        const owner = path.join(repo, 'packages/engine-core/src/sdk', engine, 'tuning.ts');
        assert.equal(source.includes(prefix), file === owner, path.relative(repo, file));
      }
    }
  }
}

testTierGraphs();
testRenderFailure();
testAuthoredLook();
testRetiredTuning();
