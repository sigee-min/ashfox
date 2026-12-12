import * as THREE from 'three';
import type { LookQualitySpec } from '../../spec/look';
import { threeAdapter } from './adapter';

// Non-PBR draws still need their original RGB blend. Keep opacity out of the
// receiver channel, attenuating the surface beneath a translucent fragment.
const receiverMaterials = new WeakSet<THREE.Material>();
const receiverScenes = new WeakSet<THREE.Scene>();

export function setReceiverPass(scene: THREE.Scene, active: boolean): void {
  if (active) receiverScenes.add(scene);
  else receiverScenes.delete(scene);
}

export function bindReceiverMask(material: THREE.Material): void {
  if (receiverMaterials.has(material)) return;
  const original = material.blending;
  if (
    original !== THREE.NormalBlending &&
    original !== THREE.AdditiveBlending &&
    original !== THREE.NoBlending
  )
    return;
  receiverMaterials.add(material);
  const transparent = material.transparent && original !== THREE.NoBlending;
  const additive = original === THREE.AdditiveBlending;
  const before = material.onBeforeRender;
  material.onBeforeRender = function (...args) {
    before.apply(this, args);
    if (this.blending !== original && this.blending !== THREE.CustomBlending) return;
    if (!receiverScenes.has(args[1])) {
      this.blending = original;
      return;
    }
    this.blending = THREE.CustomBlending;
    this.blendSrc =
      transparent && !this.premultipliedAlpha ? THREE.SrcAlphaFactor : THREE.OneFactor;
    this.blendDst = additive
      ? THREE.OneFactor
      : transparent
        ? THREE.OneMinusSrcAlphaFactor
        : THREE.ZeroFactor;
    this.blendSrcAlpha = THREE.ZeroFactor;
    this.blendDstAlpha = this.blendDst;
  };
}

type Target = THREE.WebGLRenderTarget;
type Draw = (material: THREE.ShaderMaterial, target: Target) => void;

function depthLevel(width: number, height: number): Target {
  return new THREE.WebGLRenderTarget(width, height, {
    format: THREE.RedFormat,
    type: THREE.FloatType,
    internalFormat: 'R32F',
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: false,
  });
}

// WebGL2 requires statically indexed samplers. Bind only the levels that exist.
function depthFetch(levels: readonly Target[]): string {
  const names = levels.map((_, i) => 'tLevel' + i);
  const declarations = names.map((name) => 'uniform highp sampler2D ' + name + ';');
  const cases = names.map(
    (name, i) =>
      `case ${i}: return vec3(size / ${2 ** (i + 1)}.0, texelFetch(${name}, pixel >> ${i + 1}, 0).r);`,
  );
  return [
    ...declarations,
    'vec3 fetchCell(int level, vec2 uv) { vec2 size=vec2(textureSize(tDepth,0)); ivec2 pixel=min(ivec2(uv*size),ivec2(size)-1); switch(level) {',
    ...cases,
    '} return vec3(1.0); }',
  ].join('\n');
}

function program(name: string, fragmentShader: string) {
  return new THREE.ShaderMaterial({
    name,
    vertexShader: threeAdapter().shaders.worldGradeVert,
    fragmentShader,
    depthWrite: false,
    depthTest: false,
    toneMapped: false,
    uniforms: {
      tScene: { value: null },
      tDepth: { value: null },
      tSource: { value: null },
      uReverse: { value: false },
      uFirst: { value: false },
      uInverse: { value: null },
      uProjection: { value: null },
      uWorld: { value: null },
      tSky: { value: null },
      uEnvironment: { value: 0 },
    },
  });
}

export class WorldSsr {
  private readonly levels: Target[] = [];
  private readonly depth = program('AshfoxHiZ', threeAdapter().shaders.ssrDepth);
  private readonly trace = program('AshfoxSsr', threeAdapter().shaders.ssrTrace);
  private readonly reflection = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
  });

  constructor(private readonly tier: LookQualitySpec) {}

  setSize(width: number, height: number): void {
    this.releaseLevels();
    const tier: LookQualitySpec = this.tier;
    this.reflection.setSize(
      Math.max(1, Math.floor(width * tier.ssrScale)),
      Math.max(1, Math.floor(height * tier.ssrScale)),
    );
    do {
      width = Math.ceil(width / 2);
      height = Math.ceil(height / 2);
      const target = depthLevel(width, height);
      this.trace.uniforms['tLevel' + this.levels.length] = {
        value: target.texture,
      };
      this.levels.push(target);
    } while (this.levels.length < tier.ssrHizLevels && (width > 1 || height > 1));
    this.trace.fragmentShader = threeAdapter().shaders.ssrTrace.replace(
      '// HIZ_FETCH',
      depthFetch(this.levels),
    );
    this.trace.defines = {
      SSR_TOP: this.levels.length - 1,
      SSR_ITERATIONS: tier.ssrMaxIterations,
      SSR_REFINE: tier.ssrRefineSteps,
    };
    this.trace.needsUpdate = true;
  }

  render(draw: Draw, scene: THREE.Scene, camera: THREE.Camera, source: Target): THREE.Texture {
    const d = this.depth.uniforms;
    d.uReverse!.value = camera.reversedDepth;
    d.uFirst!.value = true;
    d.tSource!.value = source.depthTexture;
    for (const level of this.levels) {
      draw(this.depth, level);
      d.uFirst!.value = false;
      d.tSource!.value = level.texture;
    }
    const u = this.trace.uniforms;
    u.uReverse!.value = camera.reversedDepth;
    u.uInverse!.value = camera.projectionMatrixInverse;
    u.tScene!.value = source.texture;
    u.tDepth!.value = source.depthTexture;
    u.uProjection!.value = camera.projectionMatrix;
    u.uWorld!.value = camera.matrixWorld;
    u.tSky!.value = scene.environment;
    u.uEnvironment!.value =
      scene.environment?.mapping === THREE.CubeUVReflectionMapping ? scene.environmentIntensity : 0;
    draw(this.trace, this.reflection);
    return this.reflection.texture;
  }

  private releaseLevels(): void {
    for (const [index, level] of this.levels.entries()) {
      level.dispose();
      delete this.trace.uniforms['tLevel' + index];
    }
    this.levels.length = 0;
  }

  dispose(): void {
    this.releaseLevels();
    this.reflection.dispose();
    this.depth.dispose();
    this.trace.dispose();
  }
}
