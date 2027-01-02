import * as THREE from 'three';
import { validSurfaceBindings } from '../../../spec/regionalIndex';
import type { ArtDirectionMaterialSpec } from '../../../spec/artDirection';
import { CSM } from 'three/examples/jsm/csm/CSM.js';
import type {
  TerrainArrayUploadSpec,
  ThreeArrayTextureHandle,
  ThreeGltfLoaderPlugin,
  ThreeGltfParser,
  ThreeMaterialHookBridge,
  ThreeProgramHook,
  ThreeSkyEnvironmentBaker,
} from '../../core/adapter';

type PaneColors = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
const paneTints = new WeakMap<PaneColors, { version: number; stained: boolean }>();

function hasStain(colors: PaneColors): boolean {
  const version = 'data' in colors ? colors.data.version : colors.version;
  const cached = paneTints.get(colors);
  if (cached?.version === version) return cached.stained;
  let i = 0;
  while (i < colors.count && colors.getX(i) === 1 && colors.getY(i) === 1 && colors.getZ(i) === 1)
    i++;
  const stained = i < colors.count;
  paneTints.set(colors, { version, stained });
  return stained;
}

// WebGL2 has one source RGB. Filter the whole stained batch before the dielectric
// draw so that its specular output stays independent of the transmission factor.
function paneFilter(): THREE.MeshBasicMaterial {
  const filter = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    fog: false,
    toneMapped: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.ZeroFactor,
    blendDst: THREE.SrcColorFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });
  filter.onBeforeCompile = (shader) => {
    // Divide out the clear factor already supplied by the dielectric draw.
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <colorspace_fragment>',
      `gl_FragColor.rgb = mix(vec3(1.0), diffuseColor.rgb, opacity)
        / mix(vec3(1.0), diffuse, opacity);`,
    );
  };
  return filter;
}

class PaneMaterial extends THREE.MeshStandardMaterial {
  private filter?: THREE.MeshBasicMaterial;

  constructor(parameters?: THREE.MeshStandardMaterialParameters) {
    super(parameters);
    this.forceSinglePass = true;
    this.blending = THREE.CustomBlending;
    this.blendDst = THREE.ConstantColorFactor;
    this.blendSrcAlpha = THREE.OneFactor;
    this.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    this.blendColor
      .setRGB(1, 1, 1)
      .lerp(this.color, this.opacity)
      .multiplyScalar(1 - this.opacity);
  }

  override onBeforeRender(...args: Parameters<THREE.Material['onBeforeRender']>): void {
    const [renderer, scene, camera, geometry, object, group] = args;
    const colors = geometry.getAttribute('color');
    if (!this.vertexColors || !colors || !hasStain(colors) || this.opacity >= 1) return;
    const filter = (this.filter ??= paneFilter());
    filter.color.copy(this.color);
    filter.opacity = this.opacity;
    filter.side = this.side;
    filter.depthTest = this.depthTest;
    filter.depthFunc = this.depthFunc;
    // r185 types the callback group as Object3D's Group instead of the geometry range.
    renderer.renderBufferDirect(
      camera,
      scene,
      geometry,
      filter,
      object,
      group as THREE.Group & THREE.GeometryGroup,
    );
  }

  override dispose(): void {
    this.filter?.dispose();
    super.dispose();
  }

  override customProgramCacheKey(): string {
    return 'ashfoxPane';
  }

  override onBeforeCompile(shader: THREE.WebGLProgramParametersWithUniforms): void {
    // Standard panes transmit through fixed-function blending. Neither the
    // physical refraction sampler nor its volume helpers participate.
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <transmission_pars_fragment>', '')
      .replace('#include <transmission_fragment>', 'totalDiffuse = vec3(0.0);');
  }
}

class EmissionMaterial extends THREE.MeshStandardMaterial {
  override customProgramCacheKey(): string {
    return 'ashfoxEmissionOnly';
  }

  override onBeforeCompile(shader: THREE.WebGLProgramParametersWithUniforms): void {
    shader.uniforms.ashfoxEmissionGain = { value: this.userData.ashfoxEmissionOnly.gain };
    shader.fragmentShader =
      'uniform float ashfoxEmissionGain;\n' +
      shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        `outgoingLight = totalEmissiveRadiance * ashfoxEmissionGain;
      #include <opaque_fragment>`,
      );
  }
}

export const paneMaterialPlugin = (parser: ThreeGltfParser): ThreeGltfLoaderPlugin => ({
  name: 'ashfoxPane',
  beforeRoot() {
    for (const [index, { extras, alphaMode }] of (parser.json.materials ?? []).entries()) {
      if (extras && !validSurfaceBindings(extras, alphaMode))
        throw new Error(`ashfox: conflicting material capabilities at ${index}`);
    }
    return null;
  },
  getMaterialType(index) {
    const extras = parser.json.materials[index].extras;
    if (extras?.ashfoxEmissionOnly) return EmissionMaterial;
    return extras?.ashfoxPane === true ? PaneMaterial : null;
  },
});

type HookedMaterial = {
  onBeforeCompile?: THREE.Material['onBeforeCompile'];
  customProgramCacheKey?: THREE.Material['customProgramCacheKey'];
};

// A hook field present but undefined drops the own override so r185's prototype default applies.
function installProgramHook(material: THREE.Material, hook: ThreeProgramHook): void {
  const target = material as HookedMaterial;
  if ('compile' in hook) {
    if (hook.compile) target.onBeforeCompile = hook.compile;
    else delete target.onBeforeCompile;
  }
  if ('cacheKey' in hook) {
    if (hook.cacheKey) target.customProgramCacheKey = hook.cacheKey;
    else delete target.customProgramCacheKey;
  }
}

function isRawBufferSource(source: TerrainArrayUploadSpec['source']): source is {
  readonly data: ArrayBufferView;
  readonly width: number;
  readonly height: number;
} {
  return (
    typeof source === 'object' && source !== null && 'data' in source && source.data !== undefined
  );
}

function validateUploadSpec(spec: TerrainArrayUploadSpec): void {
  const { srcWidth, srcHeight, cols, rows, tilePx, layerCount, unpackAlignment } = spec;
  const dims = [srcWidth, srcHeight, cols, rows, tilePx, layerCount];
  if (
    !dims.every((n) => Number.isSafeInteger(n) && n > 0) ||
    cols * tilePx > srcWidth ||
    rows * tilePx > srcHeight ||
    layerCount > cols * rows ||
    (unpackAlignment !== 1 &&
      unpackAlignment !== 2 &&
      unpackAlignment !== 4 &&
      unpackAlignment !== 8)
  ) {
    throw new Error('Invalid terrain array upload dimensions or unpack alignment');
  }
  if (isRawBufferSource(spec.source)) {
    if (!ArrayBuffer.isView(spec.source.data)) {
      throw new TypeError('Invalid terrain array buffer source');
    }
    if (spec.source.data.byteLength < srcWidth * srcHeight * 4) {
      throw new Error('Truncated terrain atlas data');
    }
  }
}

interface SavedUnpackState {
  readonly boundArrayTex: WebGLTexture | null;
  readonly align: number;
  readonly rowLength: number;
  readonly skipPixels: number;
  readonly skipRows: number;
  readonly imageHeight: number;
  readonly skipImages: number;
  readonly flipY?: boolean;
  readonly premultiplyAlpha?: boolean;
  readonly colorspace?: number;
}

function saveUnpackState(gl: WebGL2RenderingContext, touchDomFlags: boolean): SavedUnpackState {
  return {
    boundArrayTex: gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY) as WebGLTexture | null,
    align: gl.getParameter(gl.UNPACK_ALIGNMENT) as number,
    rowLength: gl.getParameter(gl.UNPACK_ROW_LENGTH) as number,
    skipPixels: gl.getParameter(gl.UNPACK_SKIP_PIXELS) as number,
    skipRows: gl.getParameter(gl.UNPACK_SKIP_ROWS) as number,
    imageHeight: gl.getParameter(gl.UNPACK_IMAGE_HEIGHT) as number,
    skipImages: gl.getParameter(gl.UNPACK_SKIP_IMAGES) as number,
    ...(touchDomFlags
      ? {
          flipY: gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL) as boolean,
          premultiplyAlpha: gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL) as boolean,
          colorspace: gl.getParameter(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL) as number,
        }
      : {}),
  };
}

function restoreUnpackState(gl: WebGL2RenderingContext, saved: SavedUnpackState): void {
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, saved.align);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, saved.rowLength);
  gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, saved.skipPixels);
  gl.pixelStorei(gl.UNPACK_SKIP_ROWS, saved.skipRows);
  gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, saved.imageHeight);
  gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, saved.skipImages);
  if (saved.flipY !== undefined) gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, saved.flipY);
  if (saved.premultiplyAlpha !== undefined) {
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, saved.premultiplyAlpha);
  }
  if (saved.colorspace !== undefined) {
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, saved.colorspace);
  }
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, saved.boundArrayTex);
}

function getAllocatedArrayTexture(
  renderer: THREE.WebGLRenderer,
  texture: THREE.DataArrayTexture,
): WebGLTexture | undefined {
  const props = renderer.properties?.get(texture) as { __webglTexture?: WebGLTexture } | undefined;
  return props?.__webglTexture;
}

function uploadArrayLayers(
  gl: WebGL2RenderingContext,
  glTex: WebGLTexture,
  spec: TerrainArrayUploadSpec,
  generateMipmaps: boolean,
): void {
  const isRaw = isRawBufferSource(spec.source);
  const isImageBitmap = typeof ImageBitmap !== 'undefined' && spec.source instanceof ImageBitmap;
  // ImageBitmap and ArrayBufferView ignore DOM unpack orientation/colorspace flags in WebGL2.
  const touchDomFlags = !isImageBitmap && !isRaw;
  const rawBytes = isRaw
    ? new Uint8Array(
        spec.source.data.buffer,
        spec.source.data.byteOffset,
        spec.source.data.byteLength,
      )
    : null;
  const saved = saveUnpackState(gl, touchDomFlags);
  try {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, glTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, spec.unpackAlignment);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, spec.srcWidth);
    gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 0);
    if (touchDomFlags) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, spec.flipY);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, spec.premultiplyAlpha);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    }
    for (let layer = 0; layer < spec.layerCount; layer += 1) {
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, (layer % spec.cols) * spec.tilePx);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, Math.floor(layer / spec.cols) * spec.tilePx);
      if (rawBytes) {
        gl.texSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          0,
          0,
          0,
          layer,
          spec.tilePx,
          spec.tilePx,
          1,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          rawBytes,
        );
      } else {
        gl.texSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          0,
          0,
          0,
          layer,
          spec.tilePx,
          spec.tilePx,
          1,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          spec.source as TexImageSource,
        );
      }
    }
    if (generateMipmaps) gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  } finally {
    restoreUnpackState(gl, saved);
  }
}

function createArrayTexture(size: number, layers: number, srgb: boolean): ThreeArrayTextureHandle {
  const texture = new THREE.DataArrayTexture(null, size, size, layers);
  texture.format = THREE.RGBAFormat;
  texture.type = THREE.UnsignedByteType;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 8;
  texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  // Allocate immutable texStorage3D via Three.js without uploading a null buffer.
  texture.source.dataReady = false;
  texture.needsUpdate = true;
  const uploadedVersions = new WeakMap<WebGLTexture, string>();
  let disposed = false;

  return {
    texture,
    isUploaded(renderer: THREE.WebGLRenderer): boolean {
      const glTex = getAllocatedArrayTexture(renderer, texture);
      return Boolean(glTex && uploadedVersions.has(glTex));
    },
    upload(renderer: THREE.WebGLRenderer, spec: TerrainArrayUploadSpec): boolean {
      if (disposed || typeof renderer?.getContext !== 'function') return false;
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (!gl || typeof gl.texSubImage3D !== 'function' || gl.isContextLost()) return false;
      validateUploadSpec(spec);
      if (spec.tilePx !== size || spec.layerCount !== layers || spec.srgb !== srgb) {
        throw new Error('Terrain array upload spec does not match allocated texture contract');
      }
      let glTex = getAllocatedArrayTexture(renderer, texture);
      if (glTex && uploadedVersions.get(glTex) === spec.version) return false;
      if (!glTex) {
        renderer.initTexture(texture);
        glTex = getAllocatedArrayTexture(renderer, texture);
      }
      if (!glTex) return false;
      uploadArrayLayers(gl, glTex, spec, texture.generateMipmaps);
      uploadedVersions.set(glTex, spec.version);
      return true;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      texture.dispose();
    },
  };
}

const CSM_DIR_SHADOW_CALL =
  'getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] )';

// Physical direct light uses this clamped cosine for both lobes. Native clearcoat
// can face the light with a separate normal, so it still needs the shadow.
const CSM_DIR_SHADOW_PCSS_CALL = [
  '',
  '#if defined(STANDARD) && !defined(USE_CLEARCOAT)',
  'dot(geometryNormal, directLight.direction) <= 0.0 ? 1.0 :',
  '#endif',
  '#ifdef ASHFOX_CSM_PCSS',
  'ashfoxGetCsmShadowPcss( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] )',
  '#else',
  CSM_DIR_SHADOW_CALL,
  '#endif',
  '',
].join('\n');

// Rewrites one anchor of the shared light chunk. A missing, repeated or partial match is an error.
function replaceAnchor(
  source: string,
  anchor: RegExp | string,
  sites: number,
  patch: string,
  replace: (found: string) => string,
): string {
  const found = source.split(anchor).length - 1;
  if (found === sites) return source.replaceAll(anchor, replace);
  const chunk = THREE.ShaderChunk.lights_fragment_begin.includes('CSM_cascades') ? 'CSM' : 'stock';
  throw new Error(
    `Ashfox ${patch} patch: expected ${sites} anchor(s) in the ${chunk} lights_fragment_begin of Three.js r${THREE.REVISION}, found ${found}`,
  );
}

/**
 * Patches r185 CSM's `lights_fragment_begin` chunk so materials defining `ASHFOX_CSM_PCSS`
 * route directional cascade lookups through `ashfoxGetCsmShadowPcss` while PCF tiers keep
 * Three's built-in `getShadow`.
 *
 * Fragment hook anchor contract (#362 / #692):
 * - CSM owns the `lights_fragment_begin` ShaderChunk expansion itself.
 * - Baked `_LIGHT_ST` binds through this adapter's `install()` chain at one anchor directly
 *   before `#include <lights_fragment_begin>` (`worldAtmo.ts` + `shaders/worldShadowBake.glsl`),
 *   so the tint modulates the material without adding light.
 */
function patchCsmLightsChunkForPcss(chunk: string): string {
  if (chunk.includes('ashfoxGetCsmShadowPcss')) return chunk;
  // Two cascaded loops and the plain directional loop CSM keeps for materials without cascades.
  return replaceAnchor(chunk, CSM_DIR_SHADOW_CALL, 3, 'CSM PCSS', () => CSM_DIR_SHADOW_PCSS_CALL);
}

const DIRECT_CALL = /RE_Direct\s*\(\s*directLight\b[^;]*;/g;
const DIR_SECTION =
  /#if\s*\(\s*NUM_DIR_LIGHTS\s*>\s*0\s*\)[\s\S]*?(?=#if\s*\(\s*NUM_RECT_AREA_LIGHTS\b)/g;
const POINT_LOOP =
  /#pragma unroll_loop_start\s+for\s*\(\s*int i = 0; i < NUM_POINT_LIGHTS;[\s\S]*?#pragma unroll_loop_end/g;
const POINT_SHADOW =
  /#if defined\( USE_SHADOWMAP \) && \( UNROLLED_LOOP_INDEX < NUM_POINT_LIGHT_SHADOWS \)[\s\S]*?#endif/g;
// Only a completed shadow cube can show that a ray escaped a room through an opening.
const POINT_GUARD = `
#ifdef ASHFOX_LAMP_ROOMS
  if (ashfoxRoom == 0 && !ashfoxInLampRoom(slot, ashfoxReceiver)) {
    #if defined(USE_SHADOWMAP) && NUM_POINT_LIGHT_SHADOWS > 0 && (defined(SHADOWMAP_TYPE_PCF) || defined(SHADOWMAP_TYPE_BASIC))
      if (slot >= NUM_POINT_LIGHT_SHADOWS || !receiveShadow || pointLightShadow.shadowIntensity < 1.0) continue;
    #else
      continue;
    #endif
  }
#endif
`;

// Keep the lighting include available to wetness and bake hooks. Only the sun
// (first directional light or its cascades) receives relief. Capping radiance
// after the shadow lookup also respects CSM fade and the PCSS variant.
function patchTerrainSun(chunk: string, sites: number): string {
  if (chunk.includes('ashfoxSunTransmission')) return chunk;
  return replaceAnchor(chunk, DIR_SECTION, 1, 'terrain sun', (section) =>
    replaceAnchor(
      section,
      DIRECT_CALL,
      sites,
      'terrain sun',
      (call) => `{
#ifdef ASHFOX_ROOM_LIGHT
  directLight.color *= ashfoxRoomSun;
#endif
#if defined(ASHFOX_POM_SHADOW_STEPS) && ASHFOX_POM_SHADOW_STEPS > 0
  if (dot(directLight.direction, directionalLights[0].direction) > 0.99999) {
    directLight.color = min(directLight.color, directionalLights[0].color * ashfoxSunTransmission);
  }
#endif
#if defined( USE_SHADOWMAP ) && defined( ASHFOX_CSM_PCSS )
  if (dot(directLight.direction, directionalLights[0].direction) > 0.99999) {
    directLight.color *= ashfoxCloudSunAtSurface();
  }
#endif
  ${call}
}`,
    ),
  );
}

// WebGL2 needs constant sampler indices only for shadow maps. Unroll just
// those lookups, keeping one BRDF and one aperture test for the whole pool.
function patchPointLightGuard(chunk: string): string {
  if (chunk.includes('ashfoxVisible')) return chunk;
  return replaceAnchor(chunk, POINT_LOOP, 1, 'point light guard', (loop) => {
    const body = loop
      .slice(loop.indexOf('{') + 1, loop.lastIndexOf('}'))
      .replace('pointLights[ i ]', 'pointLights[ slot ]');
    const lit = replaceAnchor(
      body,
      POINT_SHADOW,
      1,
      'point shadow',
      (shadow) => `
      if (!directLight.visible) continue;
      #ifdef ASHFOX_LAMP_ROOMS
        // Accumulate incident room light before the receiver's direct shadow lookup.
        if (ashfoxRoom != 0) {
          bool localFlight = (ashfoxVisible & (1u << slot)) == 0u;
          if (!localFlight && !ashfoxInLampRoom(slot, ashfoxReceiver)) continue;
          if (!localFlight && (ashfoxPane & (1u << slot)) != 0u) directLight.color *= ashfoxRoomReturn.w;
          int shade = 0;
          if (localFlight) {
            vec3 ray = mat3(uAshfoxLampFrame) * (delta * mat3(viewMatrix));
            shade = ashfoxFixtureShadow(ashfoxRoom, ashfoxReceiver, ray, true, ashfoxRoomData(256 + slot));
            if (shade == ASHFOX_PARTITION) continue;
          }
          ashfoxIndirect += ashfoxRoomBounce(directLight.color, dot(delta, delta), ashfoxRoomReturn.xy);
          if (shade != 0) continue;
          ashfoxLampMask |= 1u << slot;
        }
      #endif
      #pragma unroll_loop_start
      for ( int i = 0; i < NUM_POINT_LIGHT_SHADOWS; i ++ ) {
        if (slot == UNROLLED_LOOP_INDEX) {
          ${shadow}
        }
      }
      #pragma unroll_loop_end
    `,
    );
    const guarded = replaceAnchor(
      lit,
      DIRECT_CALL,
      1,
      'point light guard',
      (call) => POINT_GUARD + call,
    );
    return `
    #ifndef ASHFOX_LAMP_ROOMS
      const int ashfoxLampEnd = NUM_POINT_LIGHTS;
    #endif
    for (int slot = 0; slot < ashfoxLampEnd; ++slot) {
      #ifdef ASHFOX_LAMP_ROOMS
        if (ashfoxRoom != 0) {
          uint slots = (ashfoxVisible | ashfoxPane) >> uint(slot);
          if (slots == 0u) break;
          if ((slots & 1u) == 0u) continue;
        }
      #endif
      // Reject out-of-range lights before normalization, falloff and shadow sampling.
      vec3 delta = pointLights[slot].position - geometryPosition;
      float radius = pointLights[slot].distance;
      if (radius > 0.0 && dot(delta, delta) >= radius * radius) continue;
      ${guarded}
    }`;
  });
}

// CSM's chunk lacks three's probe grid term, so it gets the stock one where indirect diffuse closes.
const PROBE_GRID = /#ifdef USE_LIGHT_PROBES_GRID[\s\S]*?#endif/g;
const STOCK_PROBE_GRID = THREE.ShaderChunk.lights_fragment_begin.match(PROBE_GRID)?.[0];
const DIFFUSE_END = /#endif\s+#if defined\( RE_IndirectSpecular \)/g;

function patchProbeGrid(chunk: string, cascaded: boolean): string {
  const whole =
    cascaded && !chunk.includes('USE_LIGHT_PROBES_GRID')
      ? replaceAnchor(chunk, DIFFUSE_END, 1, 'probe grid', (end) => `${STOCK_PROBE_GRID}\n${end}`)
      : chunk;
  // Stock and cascaded chunks carry the term exactly once, or probe light is silently lost.
  return replaceAnchor(whole, PROBE_GRID, 1, 'probe grid', (term) => term);
}

// Every hook is composed before the one assignment, so a failure leaves the shared chunk untouched.
function patchLightsChunk(): void {
  const chunk = THREE.ShaderChunk.lights_fragment_begin;
  // CSM swaps its own chunk into three on every construction.
  const cascaded = chunk.includes('CSM_cascades');
  const lamps = patchPointLightGuard(patchTerrainSun(chunk, cascaded ? 5 : 1));
  const patched = patchProbeGrid(lamps, cascaded);
  THREE.ShaderChunk.lights_fragment_begin = cascaded
    ? patchCsmLightsChunkForPcss(patched)
    : patched;
}

patchLightsChunk();

function createCsm(params: ConstructorParameters<typeof CSM>[0]): CSM {
  const csm = new CSM(params);
  patchLightsChunk();
  return csm;
}

// r185 compiles conversion against an empty geometry. Its program key then
// lacks the position attribute of every real PMREM draw. Use the native LOD
// meshes and the very atlas that will receive the first bake.
class SkyPmrem extends THREE.PMREMGenerator implements ThreeSkyEnvironmentBaker {
  declare readonly _renderer: THREE.WebGLRenderer;
  declare readonly _pingPongRenderTarget: THREE.WebGLRenderTarget | null;
  declare readonly _lodMeshes: THREE.Mesh[];
  declare readonly _ggxMaterial: THREE.ShaderMaterial;
  declare readonly _cubemapMaterial: THREE.ShaderMaterial;
  declare _setSize: (size: number) => void;
  declare _allocateTargets: () => THREE.WebGLRenderTarget;

  private readonly cube = new THREE.WebGLCubeRenderTarget(256, {
    type: THREE.HalfFloatType,
    colorSpace: THREE.LinearSRGBColorSpace,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
  });
  private readonly camera = new THREE.CubeCamera(0.1, 100, this.cube);
  private atlas?: THREE.WebGLRenderTarget;

  _compileMaterial(material: THREE.ShaderMaterial) {
    const mesh = this._lodMeshes[0]!;
    mesh.material = material;
    this._renderer.compile(mesh, new THREE.OrthographicCamera());
  }

  prepare() {
    if (!this._ggxMaterial) {
      this._setSize(this.cube.width);
      this.atlas = this._allocateTargets();
      this.compileCubemapShader();
      this._compileMaterial(this._ggxMaterial);
    }
    return [this._cubemapMaterial, this._ggxMaterial];
  }

  bake(scene: THREE.Scene) {
    try {
      this.camera.update(this._renderer, scene);
      const result = this.fromCubemap(this.cube.texture, this.atlas);
      this.atlas = undefined;
      return result;
    } finally {
      // Retain the filter programs, release both scratch framebuffers.
      this.cube.dispose();
      this._pingPongRenderTarget?.dispose();
    }
  }

  override dispose() {
    this.atlas?.dispose();
    this.cube.dispose();
    super.dispose();
  }
}

/** A uniform that follows the object being drawn, on a material many objects share. */
function bindObjectUniform(
  material: THREE.Material,
  uniform: string,
  field: string,
): { value: number } {
  const held = { value: 0 };
  const before = material.onBeforeRender;
  material.onBeforeRender = function (renderer, scene, camera, geometry, object, group) {
    before.call(this, renderer, scene, camera, geometry, object, group);
    const value = object.userData[field] ?? 0;
    if (value === held.value) return;
    held.value = value;
    // Adjacent skinned meshes can share a material. r185 skips the uniform
    // upload on a repeated program, so update its cached uniform in that case.
    const current = (
      renderer.properties.get(this) as {
        currentProgram?: {
          program: WebGLProgram;
          getUniforms(): {
            setValue(gl: WebGLRenderingContext, name: string, value: number): void;
          };
        };
      }
    ).currentProgram;
    if (!current) return;
    if (renderer.state.useProgram(current.program)) renderer.state.useProgram(null!);
    else current.getUniforms().setValue(renderer.getContext(), uniform, value);
  };
  return held;
}

// The index image is data. A minified footprint resolves up to 4 x 4 texels in linear light,
// and only of the chart under its centre; w is 0 when no channel texel is there.
const CHANNEL_TEXEL = `
uniform sampler2D ashfoxIndex;
uniform sampler2D ashfoxRows;
vec4 ashfoxChannelTexel(vec2 uv, vec2 dx, vec2 dy, int row) {
  ivec2 size = textureSize(ashfoxIndex, 0);
  ivec2 last = size - 1;
  int n = int(clamp(ceil(max(length(dx * vec2(size)), length(dy * vec2(size)))), 1.0, 4.0));
  float chart = texelFetch(ashfoxIndex, clamp(ivec2(floor(uv * vec2(size))), ivec2(0), last), 0).g;
  vec3 sum = vec3(0.0);
  float count = 0.0;
  float painted = 0.0;
  for (int i = 0; i < n; i++) {
    for (int j = 0; j < n; j++) {
      vec2 at = (vec2(i, j) + 0.5) / float(n) - 0.5;
      ivec2 p = clamp(ivec2(floor((uv + dx * at.x + dy * at.y) * vec2(size))), ivec2(0), last);
      vec2 id = texelFetch(ashfoxIndex, p, 0).rg;
      if (id.g != chart) continue;
      int entry = int(id.r * 255.0 + 0.5);
      if (entry == 0) sum += texelFetch(map, p, 0).rgb;
      else {
        sum += texelFetch(ashfoxRows, ivec2(entry, row), 0).rgb;
        painted = 1.0;
      }
      count += 1.0;
    }
  }
  return vec4(sum / max(count, 1.0), painted);
}
`;

// A named channel replaces the authored albedo, and what it gives off, with its row colour.
// The textured tiers read the entry from the index image, a far tier from its corners.
function bindChannels(
  material: THREE.Material,
  rows: { value: THREE.DataTexture },
  index?: THREE.Texture,
) {
  const code = bindObjectUniform(material, 'ashfoxRow', 'ashfoxRow');
  const before = material.onBeforeRender;
  material.onBeforeRender = function (renderer, scene, camera, geometry, object, group) {
    before.call(this, renderer, scene, camera, geometry, object, group);
    // With no GPU copy (new, grown, disposed, context lost) the upload must take every row.
    const held = renderer.properties.get(rows.value) as { __webglTexture?: WebGLTexture };
    if (!held.__webglTexture) rows.value.clearUpdateRanges();
  };
  const previous = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  const mode = index ? '|channels:index' : '|channels';
  material.customProgramCacheKey = () => key + mode;
  material.onBeforeCompile = function (shader, renderer) {
    previous.call(this, shader, renderer);
    shader.uniforms.ashfoxRows = rows;
    if (index) shader.uniforms.ashfoxIndex = { value: index };
    const row = shader.instancing ? 'vAshfoxRow' : 'ashfoxRow';
    if (!shader.instancing) shader.uniforms.ashfoxRow = code;
    const rowDeclared = shader.instancing
      ? 'flat varying int vAshfoxRow;'
      : 'uniform int ashfoxRow;';
    shader.vertexShader =
      `attribute float _ashfox_entry;
uniform sampler2D ashfoxRows;
varying vec4 vAshfoxAuthored;
${rowDeclared}
${shader.instancing ? 'attribute float aRow;' : ''}
` +
      shader.vertexShader.replace(
        '#include <color_vertex>',
        `#include <color_vertex>
vAshfoxAuthored = vec4(0.0);
${shader.instancing ? 'vAshfoxRow = int(aRow + 0.5);' : ''}
#ifdef USE_COLOR
if (_ashfox_entry > 0.5) {
  vAshfoxAuthored = vec4(vColor.rgb, 1.0);
  vColor.rgb = texelFetch(ashfoxRows, ivec2(int(_ashfox_entry + 0.5), ${row}), 0).rgb;
}
#endif`,
      );
    const textured = index
      ? `#ifdef USE_MAP
{
  vec2 ashfoxUv = ${shader.fragmentShader.includes('ashfoxAtlasUv') ? 'ashfoxAtlasUv' : 'vMapUv'};
  vec4 texel = ashfoxChannelTexel(ashfoxUv, dFdx(vMapUv), dFdy(vMapUv), ${row});
  if (texel.w > 0.0) {
    ashfoxChosen = vec4(texel.rgb, 1.0);
    ashfoxAuthored = sampledDiffuseColor.rgb;
    diffuseColor.rgb = diffuse * texel.rgb;
  }
}
#endif`
      : '';
    shader.fragmentShader = shader.fragmentShader
      .replace(
        'void main() {',
        `varying vec4 vAshfoxAuthored;
${rowDeclared}
${index ? '#ifdef USE_MAP' + CHANNEL_TEXEL + '#endif' : ''}
void main() {`,
      )
      .replace(
        '#include <color_fragment>',
        `vec4 ashfoxChosen = vec4(0.0);
vec3 ashfoxAuthored = vec3(0.0);
${textured}
#include <color_fragment>
#ifdef USE_COLOR
if (vAshfoxAuthored.a > 0.5) {
  ashfoxChosen = vec4(vColor.rgb, 1.0);
  ashfoxAuthored = vAshfoxAuthored.rgb;
}
#endif`,
      )
      .replace(
        '#include <lights_physical_fragment>',
        `if (ashfoxChosen.w > 0.0) {
  float ashfoxGlow = max(totalEmissiveRadiance.r, max(totalEmissiveRadiance.g, totalEmissiveRadiance.b));
  float ashfoxMost = max(ashfoxAuthored.r, max(ashfoxAuthored.g, ashfoxAuthored.b));
  totalEmissiveRadiance = ashfoxChosen.rgb * (ashfoxGlow / max(ashfoxMost, 0.001));
}
#include <lights_physical_fragment>`,
      );
  };
}

// Shared atlas rectangles come from the compiler, in final glTF UV space.
function bindPaint(material: THREE.Material) {
  const tiles = material.userData.ashfoxPatches as {
    mask: number;
    value: number;
    rect: number[];
    offset: number[];
  }[];
  if (!tiles?.length) return;
  const uv = tiles
    .map(({ mask, value, rect, offset }) => {
      if (
        rect.length !== 4 ||
        offset.length !== 2 ||
        ![...rect, ...offset].every(Number.isFinite) ||
        ![mask, value].every((n) => Number.isInteger(n) && n > 0 && n <= 0xffffffff)
      )
        throw new Error('Invalid atlas selection');
      return `if ((choice & ${mask}u) == ${value}u && all(greaterThanEqual(uv,vec2(${rect.slice(0, 2)}))) && all(lessThan(uv,vec2(${rect.slice(2)})))) return uv+vec2(${offset});`;
    })
    .join('\n');
  const code = bindObjectUniform(material, 'ashfoxChoice', 'ashfoxChoice');
  const previous = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => key + '|' + uv;
  material.onBeforeCompile = function (shader, renderer) {
    previous.call(this, shader, renderer);
    // r185 defines USE_INSTANCING only in the vertex stage.
    if (shader.instancing) {
      shader.vertexShader =
        'attribute uint aPaint;\nflat varying uint vPaint;\n' +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\nvPaint=aPaint;',
        );
    } else shader.uniforms.ashfoxChoice = code;
    shader.fragmentShader =
      `${shader.instancing ? 'flat varying uint vPaint;' : 'uniform uint ashfoxChoice;'}
 vec2 ashfoxSelectUv(vec2 uv){
 uint choice=${shader.instancing ? 'vPaint' : 'ashfoxChoice'};
 if(choice==0u) return uv;
 ${uv}
 return uv;
 }
 ` +
      shader.fragmentShader.replace(
        '#include <map_fragment>',
        'vec2 ashfoxAtlasUv = ashfoxSelectUv(vMapUv);\n#include <map_fragment>',
      );
    // All exported actor maps share UV0. Keep the original derivatives across tile boundaries.
    for (const chunk of [
      'map_fragment',
      'emissivemap_fragment',
      'roughnessmap_fragment',
      'metalnessmap_fragment',
      'normal_fragment_maps',
      'aomap_fragment',
    ] as const) {
      shader.fragmentShader = shader.fragmentShader.replace(
        `#include <${chunk}>`,
        THREE.ShaderChunk[chunk].replaceAll(
          /texture2D\( (\w+), v\w+Uv \)/g,
          'textureGrad($1,ashfoxAtlasUv,dFdx(vMapUv),dFdy(vMapUv))',
        ),
      );
    }
  };
}

/** r185 `onBeforeCompile` / `customProgramCacheKey` chaining, PMREM, CSM and array textures. */
export const THREE_V185_MATERIAL_HOOKS: ThreeMaterialHookBridge = Object.freeze({
  voxelPane({ ior, roughness, albedoLinear }: ArtDirectionMaterialSpec) {
    const reflectance = ((ior - 1) / (ior + 1)) ** 2;
    const pane = new PaneMaterial({
      color: new THREE.Color().fromArray(albedoLinear),
      opacity: Number((1 - (1 - reflectance) ** 2).toFixed(4)),
      roughness,
      transparent: true,
      depthWrite: false,
    });
    pane.userData.ashfoxPane = true;
    return pane;
  },
  read: (material: THREE.Material): ThreeProgramHook => ({
    compile: material.onBeforeCompile,
    cacheKey: material.customProgramCacheKey,
  }),
  readDefaults: (): ThreeProgramHook => ({
    compile: THREE.Material.prototype.onBeforeCompile,
    cacheKey: THREE.Material.prototype.customProgramCacheKey,
  }),
  install: installProgramHook,
  bindPaint,
  bindChannels,
  createSkyEnvironmentBaker: (renderer: THREE.WebGLRenderer) => new SkyPmrem(renderer),
  createCsm,
  createArrayTexture,
});
