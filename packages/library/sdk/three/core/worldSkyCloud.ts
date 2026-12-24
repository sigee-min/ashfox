import * as THREE from 'three';
import { threeAdapter, withRenderState } from './adapter';
import { bakeCloudNoise, cloudNoiseTarget } from './cloudVolume';

/** The sky's clouds are marched once per block of this many pixels on a side. */
const SKY_CLOUD_BLOCK = 4;

export const createSkyMaterial = (
  uniforms: THREE.ShaderMaterial['uniforms'],
): THREE.ShaderMaterial => {
  const material = new THREE.ShaderMaterial({
    name: 'world_sky',
    side: THREE.BackSide,
    depthTest: true,
    depthWrite: false,
    depthFunc: THREE.LessEqualDepth,
    fog: false,
    uniforms,
    vertexShader: threeAdapter().shaders.worldSkyVert,
    fragmentShader: threeAdapter().shaders.worldSkyFrag,
  });
  material.onBeforeRender = bakeCloudNoise;
  return material;
};

/** The sky dome: the sky material with its clouds read from the pass at a quarter of the size. */
export const createSkyDomeMaterial = (
  uniforms: THREE.ShaderMaterial['uniforms'],
): THREE.ShaderMaterial => {
  const material = createSkyMaterial(uniforms);
  material.defines = { ASHFOX_CLOUD_BLOCKS: '' };
  return material;
};

// A full-screen quad that carries each low pixel's view ray in the sky dome's own space.
const SKY_CLOUD_VERT = `uniform mat4 uCloudRay;
uniform vec2 uCloudZ;
uniform vec2 uCloudScale;
varying vec3 vNear;
varying vec3 vFar;
void main() {
  vec2 ndc = (position.xy + 1.0) * uCloudScale - 1.0;
  vec4 near = uCloudRay * vec4(ndc, uCloudZ.x, 1.0);
  vec4 far = uCloudRay * vec4(ndc, uCloudZ.y, 1.0);
  vNear = near.xyz / near.w;
  vFar = far.xyz / far.w;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

// A block is marched in full when its 3x3 low samples span more than 8 display codes, or when any
// block of the 3x3 around it has both cloud and clear sky among its own 3x3 low samples.
const SKY_CLOUD_BLOCK_FRAG = `uniform sampler2D uCloudLow;
uniform sampler2D uCloudCodes;
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  ivec2 last = textureSize(uCloudLow, 0) - 1;
  bool cloudy[25];
  for (int j = 0; j < 5; j++)
    for (int i = 0; i < 5; i++)
      cloudy[j * 5 + i] = texelFetch(uCloudLow, clamp(at + ivec2(i - 2, j - 2), ivec2(0), last), 0).a > 0.0;
  vec3 low = vec3(1.0);
  vec3 high = vec3(0.0);
  bool border = false;
  for (int j = 0; j < 3; j++)
    for (int i = 0; i < 3; i++) {
      vec3 code = texelFetch(uCloudCodes, clamp(at + ivec2(i - 1, j - 1), ivec2(0), last), 0).rgb;
      low = min(low, code);
      high = max(high, code);
      bool some = false;
      bool none = false;
      for (int v = 0; v < 3; v++)
        for (int u = 0; u < 3; u++)
          if (cloudy[(j + v) * 5 + i + u]) some = true;
          else none = true;
      border = border || (some && none);
    }
  vec3 span = high - low;
  gl_FragColor = vec4(border || max(span.r, max(span.g, span.b)) > 8.0 / 255.0 ? 1.0 : 0.0);
}`;

export const createRayMaterial = (sky: THREE.ShaderMaterial['uniforms']): THREE.ShaderMaterial => {
  const material = new THREE.ShaderMaterial({
    name: 'world_sky_cloud',
    glslVersion: THREE.GLSL3,
    defines: { ASHFOX_CLOUD_PASS: '' },
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      ...sky,
      uCloudRay: { value: new THREE.Matrix4() },
      uCloudZ: { value: new THREE.Vector2() },
      uCloudScale: { value: new THREE.Vector2() },
      uCloudRadius: { value: 0 },
      toneMappingExposure: { value: 1 },
    },
    vertexShader: SKY_CLOUD_VERT,
    fragmentShader: threeAdapter().shaders.worldSkyFrag,
  });
  material.onBeforeRender = bakeCloudNoise;
  return material;
};

export const createBlockMaterial = (): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    name: 'world_sky_cloud_blocks',
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    uniforms: { uCloudLow: { value: null }, uCloudCodes: { value: null } },
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: SKY_CLOUD_BLOCK_FRAG,
  });

/**
 * The sky's clouds at a quarter of the drawn size, and the blocks of it the sky marches again per
 * pixel. Drawn for whatever camera and target are about to draw the sky; nothing is kept over frames.
 */
function createSkyCloudPass(skyUniforms: THREE.ShaderMaterial['uniforms'], radius: number) {
  const rays = createRayMaterial(skyUniforms);
  const blocks = createBlockMaterial();
  const r = rays.uniforms;
  r.uCloudRadius!.value = radius;
  const uniforms = {
    uCloudLow: { value: null as THREE.Texture | null },
    uCloudMask: { value: null as THREE.Texture | null },
    uCloudOrigin: { value: new THREE.Vector2() },
  };
  const geometry = new THREE.PlaneGeometry(2, 2);
  const quad = new THREE.Mesh(geometry, rays);
  quad.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(quad);
  const flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const low = new THREE.WebGLRenderTarget(1, 1, {
    count: 2,
    type: THREE.HalfFloatType,
    depthBuffer: false,
  });
  const mask = new THREE.WebGLRenderTarget(1, 1, {
    format: THREE.RedFormat,
    depthBuffer: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
  });
  const viewport = new THREE.Vector4();
  const fromWorld = new THREE.Matrix4();
  const pass = (
    renderer: THREE.WebGLRenderer,
    material: THREE.ShaderMaterial,
    to: THREE.WebGLRenderTarget,
  ) => {
    quad.material = material;
    renderer.setRenderTarget(to);
    renderer.render(scene, flat);
  };
  return {
    /** Uniforms of the sky material that composites the pass. */
    uniforms,
    exposure: r.toneMappingExposure as { value: number },
    draw(renderer: THREE.WebGLRenderer, camera: THREE.Camera, sky: THREE.Object3D): void {
      renderer.getCurrentViewport(viewport);
      const width = Math.ceil(viewport.z / SKY_CLOUD_BLOCK);
      const height = Math.ceil(viewport.w / SKY_CLOUD_BLOCK);
      low.setSize(width, height);
      mask.setSize(width, height);
      uniforms.uCloudOrigin.value.set(viewport.x, viewport.y);
      uniforms.uCloudLow.value = low.textures[0]!;
      uniforms.uCloudMask.value = mask.texture;
      blocks.uniforms.uCloudLow!.value = low.textures[0];
      blocks.uniforms.uCloudCodes!.value = low.textures[1];
      (r.uCloudScale!.value as THREE.Vector2).set(
        (width * SKY_CLOUD_BLOCK) / viewport.z,
        (height * SKY_CLOUD_BLOCK) / viewport.w,
      );
      const reversed = renderer.capabilities.reversedDepthBuffer;
      (r.uCloudZ!.value as THREE.Vector2).set(reversed ? 0.75 : 0.25, reversed ? 0.25 : 0.75);
      (r.uCloudRay!.value as THREE.Matrix4)
        .copy(fromWorld.copy(sky.matrixWorld).invert())
        .multiply(camera.matrixWorld)
        .multiply(camera.projectionMatrixInverse);
      const { autoReset } = renderer.info;
      // The two draws belong to the frame under way, not to a new one.
      renderer.info.autoReset = false;
      withRenderState(renderer, () => {
        pass(renderer, rays, low);
        pass(renderer, blocks, mask);
      });
      renderer.info.autoReset = autoReset;
    },
    dispose(): void {
      low.dispose();
      mask.dispose();
      geometry.dispose();
      rays.dispose();
      blocks.dispose();
    },
  };
}

/**
 * The sky dome of one mount: whoever draws it first fills its table and draws its clouds, with or
 * without a renderer at mount. The environment bake takes `envMaterial`, which marches per pixel.
 */
export function createSkyDome(
  uniforms: THREE.ShaderMaterial['uniforms'],
  radius: number,
  fillTable: (renderer: THREE.WebGLRenderer) => void,
) {
  const clouds = createSkyCloudPass(uniforms, radius);
  const material = createSkyDomeMaterial({ ...uniforms, ...clouds.uniforms });
  const envMaterial = createSkyMaterial(uniforms);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(radius, 32, 16), material);
  sky.name = 'ashfoxWorldSky';
  sky.frustumCulled = false;
  sky.renderOrder = 900;
  sky.onBeforeRender = (renderer, _scene, camera) => {
    fillTable(renderer);
    clouds.draw(renderer, camera, sky);
  };
  return {
    sky,
    material,
    envMaterial,
    /** The stage's exposure: the block choice compares display codes. */
    expose(renderer: THREE.WebGLRenderer | undefined): void {
      if (renderer) clouds.exposure.value = renderer.toneMappingExposure;
    },
    dispose(): void {
      sky.geometry.dispose();
      material.dispose();
      envMaterial.dispose();
      clouds.dispose();
      cloudNoiseTarget().dispose();
    },
  };
}
