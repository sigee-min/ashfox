import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  LOOK_QUALITY_TIERS,
  type LookQualitySpec,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import {
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { mockRenderer, targetBytes } from '../support/csmrenderer';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';
import { baseAtmosphere, testCamera } from '../support/worldatmo';

// Epic #686 limits at the two reference display sizes.
const tiers = [
  ['ultra', 4, 0.5, 5, 256],
  ['high', 4, 0.5, 3, 160],
  ['balanced', 2, 0.25, 3, 96],
  ['mobile', 0, 0, 2, 48],
] as const;

function renderPostFixture(
  quality: LookQualityTier,
  width: number,
  height: number,
  samples?: Parameters<typeof mockRenderer>[3],
) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const mock = mockRenderer(scene, width, height, samples);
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

function checkSsrGraph(
  draws: ReturnType<typeof renderPostFixture>['draws'],
  source: THREE.WebGLRenderTarget,
  { ssrScale: scale, ssrHizLevels }: LookQualitySpec,
) {
  const hiz = draws.filter((d) => d.name === 'AshfoxHiZ');
  const reflection = draws.find((d) => d.name === 'AshfoxSsr')?.target;
  assert.equal(hiz.length, ssrHizLevels);
  for (const [index, { target }] of hiz.entries()) {
    assert.equal(target?.texture.internalFormat, 'R32F');
    assert.deepEqual(
      [target?.width, target?.height],
      [Math.ceil(source.width / 2 ** (index + 1)), Math.ceil(source.height / 2 ** (index + 1))],
    );
  }
  if (scale)
    assert.deepEqual(
      [reflection?.width, reflection?.height],
      [Math.floor(source.width * scale), Math.floor(source.height * scale)],
    );
  else assert.equal(reflection, undefined);
  return hiz;
}
function testTierGraphs(): void {
  for (const [quality, samples, aoScale, levels, limit] of tiers) {
    for (const [width, height] of [
      [1920, 1080],
      [2560, 1440],
    ] as const) {
      const { post, draws, targets, camera } = renderPostFixture(quality, width, height);
      const source = draws[0]!.target!;
      assert.equal(
        [...targets].filter((target) => target.depthTexture).length,
        1,
        'no water target',
      );
      assert.equal(source.samples, samples);
      assert.equal(source.texture.type, THREE.HalfFloatType);
      assert.ok(source.depthTexture instanceof THREE.DepthTexture);
      const hiz = checkSsrGraph(draws, source, LOOK_QUALITY_TIERS[quality]);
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
          ...Array(hiz.length).fill('AshfoxHiZ'),
          ...(aoScale ? ['AshfoxSsr'] : []),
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
      assert.equal(targets.size, 1 + levels + hiz.length + 2 * Number(aoScale > 0));
      assert.ok(
        [...targets].reduce((sum, target) => sum + targetBytes(target), 0) < limit * 1024 ** 2,
      );
      post.render(camera);
      assert.equal(targets.size, 1 + levels + hiz.length + 2 * Number(aoScale > 0));
      post.dispose();
      assert.equal(targets.size, 0);
    }
  }
}

function testAttachmentSampleCounts(): void {
  for (const [color, depth, expected] of [
    [[2, 1], [4, 2], 2],
    [[4, 2], [2], 2],
    [[2], [4], 0],
    [[], [4, 2], 0],
  ] as const) {
    const { renderer, post, draws } = renderPostFixture('high', 64, 64, [color, depth]);
    assert.equal(renderer.capabilities.maxSamples, 4);
    assert.equal(draws[0]?.target?.samples, expected);
    post.dispose();
  }
}

interface ScenePixels {
  color: (number | undefined)[];
  depth: number[];
}

function mockResolvedPixels(renderer: THREE.WebGLRenderer) {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const buffers = new Map<WebGLFramebuffer, ScenePixels>();
  const textures = new Map<THREE.Texture, ScenePixels>();
  const bindings = new Map<number, WebGLFramebuffer | null>();
  const buffer = (fbo: WebGLFramebuffer): ScenePixels => {
    let pixels = buffers.get(fbo);
    if (!pixels) {
      pixels = { color: [], depth: [] };
      buffers.set(fbo, pixels);
    }
    return pixels;
  };
  gl.bindFramebuffer = (binding, fbo) => {
    bindings.set(binding, fbo);
  };
  gl.getParameter = (name) =>
    bindings.get(
      name === gl.READ_FRAMEBUFFER_BINDING ? gl.READ_FRAMEBUFFER : gl.DRAW_FRAMEBUFFER,
    ) ?? null;
  gl.blitFramebuffer = (...args) => {
    const src = buffer(bindings.get(gl.READ_FRAMEBUFFER)!);
    const dst = buffer(bindings.get(gl.DRAW_FRAMEBUFFER)!);
    if (args[8]! & gl.COLOR_BUFFER_BIT) dst.color = [...src.color];
    if (args[8]! & gl.DEPTH_BUFFER_BIT) dst.depth = [...src.depth];
  };
  renderer.getContext = () => gl;
  return {
    textures,
    attachment(target: THREE.WebGLRenderTarget): ScenePixels {
      const props = renderer.properties.get(target) as {
        __webglFramebuffer: WebGLFramebuffer;
      };
      const pixels = buffer(props.__webglFramebuffer);
      textures.set(target.texture, pixels);
      return pixels;
    },
  };
}

function drawWaterPixels(pixels: ScenePixels, samples: number): void {
  // The explicit resolve has discarded the source MSAA color renderbuffer.
  if (samples) pixels.color = [undefined, undefined, undefined];
  for (const index of [1, 2]) {
    const waterDepth = 0.5;
    if (waterDepth >= (pixels.depth[index] ?? 1)) continue;
    pixels.color[index] = 0.75;
    pixels.depth[index] = waterDepth;
  }
}

function testExplicitResolveWaterPixels(): void {
  const scene = new THREE.Scene();
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(),
    new THREE.ShaderMaterial({
      uniforms: {
        uSceneColorMap: { value: null },
        uSceneDepthMap: { value: null },
      },
    }),
  );
  water.position.z = -2;
  scene.add(water);
  scene.userData.__ashfoxWaterPostRegistry = {
    meshes: new Set([water]),
    mats: new Set([water.material]),
  };
  const { renderer } = mockRenderer(scene, 64, 64);
  const { textures, attachment } = mockResolvedPixels(renderer);
  const opaqueColor = [0.25, 0.5, 1.5];
  const opaqueDepth = [0.6, 0.3, 0.8];
  let graded: ScenePixels | undefined;
  renderer.render = (s) => {
    if (s === scene) {
      const target = renderer.getRenderTarget()!;
      const resolved = attachment(target);
      if (renderer.autoClear) {
        assert.equal(target.samples, 4);
        resolved.color = [...opaqueColor];
        resolved.depth = [...opaqueDepth];
      } else {
        assert.equal(water.material.depthWrite, true);
        assert.equal(water.material.blending, THREE.NoBlending);
        const refraction = textures.get(water.material.uniforms.uSceneColorMap!.value);
        assert.deepEqual(refraction?.color, opaqueColor);
        drawWaterPixels(resolved, target.samples);
      }
    } else {
      const { material } = s.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
      if (material.name === 'AshfoxWorldGradeShader') {
        graded = textures.get(material.uniforms.tDiffuse!.value);
      }
    }
  };
  const post = createAshfoxWorldPost(renderer, scene, { quality: 'high' });
  post.setEnabled(true);
  assert.equal(post.render(new THREE.PerspectiveCamera()), true);
  assert.equal(water.material.blending, THREE.NormalBlending);
  assert.deepEqual(graded, {
    color: [0.25, 0.5, 0.75],
    depth: [0.6, 0.3, 0.5],
  });
  post.dispose();
  water.geometry.dispose();
  water.material.dispose();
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
  renderer.toneMapping = THREE.ReinhardToneMapping;
  renderer.autoClear = false;
  post.setEnabled(true);
  assert.throws(() => post.render(camera), /GTAO draw failed/);
  assert.equal(renderer.getRenderTarget(), restoreTarget);
  assert.equal(renderer.autoClear, false);
  assert.equal(renderer.toneMapping, THREE.ReinhardToneMapping);
  assert.equal(camera.layers.mask, 1);
  post.dispose();
  restoreTarget.dispose();
  assert.equal(targets.size, 0);
}

function authoredAtmosphere(threshold: number, contrast: number, saturation: number, ev: number) {
  return baseAtmosphere({
    bloom: { threshold, intensity: 0.3 },
    grade: {
      warmRgb: [255, 230, 180],
      coolRgb: [190, 200, 255],
      contrast,
      saturation,
    },
    exposureEv: ev,
  });
}

function bloomFixturePixels(
  material: THREE.ShaderMaterial,
  width: number,
  height: number,
): readonly GlslValue[] {
  const { fragmentShader, uniforms } = material;
  const noCamera = fragmentShader.replace(
    /#ifdef ASHFOX_(?:POST_DOF|BLOOM_METER)\n[\s\S]*?(?:#else\n([\s\S]*?))?#endif\n/g,
    '$1',
  );
  const sourceSize = uniforms.tBloomSource!.value.image;
  const size = uniforms.uBloomSize!.value.toArray();
  return [0, 1].map((x) =>
    evaluateKernel(
      noCamera,
      'ashfoxBloomPrefilter',
      [0, [x, 0], size, uniforms.uBloomThreshold!.value, [2, 2, 2]],
      {
        vec4: (rgb, alpha) => [...(rgb as number[]), Number(alpha)],
        textureSize: () => [sourceSize.width, sourceSize.height],
        ivec2: (...coords) => coords.map(Number).map(Math.trunc),
        texelFetch: (_source, coords, lod) => {
          assert.ok(Array.isArray(coords));
          const [sx, sy] = coords as number[];
          assert.ok(sx! >= 0 && sx! < width && sy! >= 0 && sy! < height);
          assert.equal(lod, 0);
          const light = sx! < 4 ? 0.8 : sx === width - 1 && sy === height - 1 ? 2 : 0;
          return [light, light, light, sx === 4 && sy === 0 ? 0.5 : 0];
        },
      },
    ),
  );
}

function testBloomPixels(): void {
  for (const [width, height, footprintArea] of [
    [8, 4, 16],
    [9, 5, 25],
  ] as const) {
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    root.userData.worldMeta = { atmosphere: authoredAtmosphere(0.88, 1, 1, 0) };
    const atmo = createAshfoxWorldAtmosphere(scene);
    atmo.attach(root);
    atmo.setEnabled(true);
    const { renderer } = mockRenderer(scene, width, height);
    const post = createAshfoxWorldPost(renderer, scene, {
      quality: 'balanced',
    });
    let output: readonly GlslValue[] | undefined;
    renderer.render = (s) => {
      const mesh = s.children[0];
      if (!(mesh instanceof THREE.Mesh) || mesh.material.name !== 'AshfoxBloomPrefilter') return;
      assert.ok(mesh.material.uniforms.tReflection.value instanceof THREE.Texture);
      output = bloomFixturePixels(mesh.material, width, height);
    };
    post.setEnabled(true);
    assert.equal(post.render(new THREE.PerspectiveCamera()), true);
    assert.ok(output);
    assert.deepEqual(output[0], [0, 0, 0, 0], 'below-threshold white wall');
    const lantern = (2 - 0.88 + (1 - 0.88)) / footprintArea;
    assert.deepEqual(
      output[1],
      [lantern, lantern, lantern, 0],
      'one-pixel HDR lantern and reflected light',
    );
    post.dispose();
    atmo.dispose();
  }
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
        exposures.push(uniforms.uExposureBias.value);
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
      cameraSpawn: testCamera(ev, { preset: 'fixed_exposure' }),
    };
    atmo.attach(root);
    atmo.setEnabled(true);
    post.render(camera);
    post.render(camera);
  }
  assert.deepEqual(thresholds, [0.62, 0.62, 2, 2]);
  assert.deepEqual(exposures, [-1, -1, 1, 1]);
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
    fs.readFileSync(path.join(repo, 'packages/library/sdk/spec/adoption.json'), 'utf8'),
  );
  const staged = {
    unity: [
      { issue: 696, prefix: 'STAGED_UNITY_POST_' },
      { issue: 1177, prefix: 'STAGED_UNITY_PLANAR_' },
      { issue: 1177, prefix: 'STAGED_PLANAR' },
    ],
    godot: [
      { issue: 697, prefix: 'STAGED_GODOT_POST_' },
      { issue: 1178, prefix: 'STAGED_PLANAR' },
    ],
  };
  assert.deepEqual(adoption.stagedEmitterConstants, staged);
  const sdk = path.join(repo, 'packages/engine-core/src/sdk');
  const owners = new Map<string, Set<string>>([
    ['STAGED_PLANAR', new Set([path.join(sdk, 'planar.ts')])],
  ]);
  for (const [engine, registrations] of Object.entries(staged)) {
    for (const { prefix } of registrations) {
      const files = owners.get(prefix) ?? new Set<string>();
      files.add(path.join(sdk, engine, 'tuning.ts'));
      owners.set(prefix, files);
    }
  }
  const retired =
    /\b(?:bloomStrength|bloomRadius|bloomThreshold|gradeVibrance|gradeContrast|gradeShadowTint|gradeHighlightTint|gradeVignette|acesExposure|WORLD_GRADE_SHADER_SPEC)\b/;
  for (const base of ['packages/library/sdk', 'packages/engine-core/src']) {
    for (const entry of fs.readdirSync(path.join(repo, base), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || entry.name.endsWith('.json')) continue;
      const file = path.join(entry.parentPath, entry.name);
      const source = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(source, retired, path.relative(repo, file));
      for (const [prefix, files] of owners) {
        assert.equal(source.includes(prefix), files.has(file), path.relative(repo, file));
      }
    }
  }
}

testTierGraphs();
testAttachmentSampleCounts();
testExplicitResolveWaterPixels();
testBloomPixels();
testRenderFailure();
testAuthoredLook();
testRetiredTuning();
