import * as THREE from 'three';
import { VOLUMETRIC } from '../../spec/ambient';
import type { LookQualitySpec } from '../../spec/look';
import { threeAdapter, type ThreeCsm } from './adapter';
import {
  createPostMaterial,
  postTarget,
  setPostDefine,
  POST_HDR_BYTES_PER_PIXEL,
  type DrawWorldPost,
} from './worldPostDraw';

export interface WorldVolumeLighting {
  readonly csm: ThreeCsm | null;
  readonly fogDensity: number;
  readonly heightFalloff: number;
  readonly referenceHeight: number;
  readonly sunColor: THREE.Color;
  readonly lightDir: THREE.Vector3;
  readonly sunPower: number;
  forEachPointLight(visitor: (light: THREE.PointLight) => void): void;
  forEachLight(visitor: (light: THREE.PointLight) => void): void;
}

export function volumetricBytesPerPixel(tier: LookQualitySpec): number {
  return POST_HDR_BYTES_PER_PIXEL * tier.volumetricScale ** 2;
}

interface VolumeHalo {
  readonly sphere: THREE.Vector4;
  readonly radiance: THREE.Color;
  score: number;
}

class VolumeHaloRanking {
  private readonly lights: VolumeHalo[];
  private readonly staging: VolumeHalo;
  private readonly center = new THREE.Vector3();
  private readonly sphere = new THREE.Sphere(this.center);
  private readonly frustum = new THREE.Frustum();
  private readonly matrix = new THREE.Matrix4();
  private camera: THREE.Camera | null = null;
  size = 0;

  constructor(max: number) {
    const entry = () => ({ sphere: new THREE.Vector4(), radiance: new THREE.Color(), score: 0 });
    this.lights = Array.from({ length: max }, entry);
    this.staging = entry();
  }

  getPositions(): THREE.Vector4[] {
    return this.lights.map((light) => light.sphere);
  }

  getRadiances(): THREE.Color[] {
    return this.lights.map((light) => light.radiance);
  }

  select(camera: THREE.Camera, lighting: WorldVolumeLighting): void {
    this.camera = camera;
    this.size = 0;
    this.frustum.setFromProjectionMatrix(
      this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    lighting.forEachLight(this.consider);
    this.camera = null;
  }

  private readonly consider = (light: THREE.PointLight): void => {
    if (light.intensity <= 0 || light.distance <= 0) return;
    light.getWorldPosition(this.center);
    const radius = Math.min(light.distance, VOLUMETRIC.haloRadiusMaxM);
    this.sphere.radius = radius;
    if (!this.frustum.intersectsSphere(this.sphere)) return;
    const camera = this.camera!;
    this.center.applyMatrix4(camera.matrixWorldInverse);
    const radiusSquared = radius ** 2;
    const orthographic = camera.projectionMatrix.elements[11] === 0;
    const distanceSquared = orthographic ? 1 : Math.max(this.center.lengthSq(), 1e-6);
    const projectedArea = radiusSquared / distanceSquared;
    const projectedCoverage = orthographic ? projectedArea : Math.min(1, projectedArea);
    const colorLuminance = light.color.r * 0.2126 + light.color.g * 0.7152 + light.color.b * 0.0722;
    const score = projectedCoverage * light.intensity * colorLuminance;
    this.staging.sphere.set(this.center.x, this.center.y, this.center.z, radius);
    this.staging.radiance.copy(light.color).multiplyScalar(light.intensity);
    this.staging.score = score;
    this.insert();
  };

  private insert(): void {
    const end = Math.min(this.size, this.lights.length - 1);
    let index = end;
    if (end < this.size && this.lights[end]!.score >= this.staging.score) return;
    while (index > 0 && this.lights[index - 1]!.score < this.staging.score) {
      this.copy(this.lights[index]!, this.lights[index - 1]!);
      index--;
    }
    this.copy(this.lights[index]!, this.staging);
    this.size = Math.min(this.size + 1, this.lights.length);
  }

  private copy(target: VolumeHalo, source: VolumeHalo): void {
    target.sphere.copy(source.sphere);
    target.radiance.copy(source.radiance);
    target.score = source.score;
  }
}

function createVolumeBlueNoise(): THREE.DataTexture {
  // Void-and-cluster ranks on a periodic 8×8 tile, seed 806.
  const ranks = [
    2, 38, 20, 9, 41, 5, 48, 19, 32, 11, 57, 50, 18, 55, 15, 62, 53, 43, 26, 1, 34, 27, 39, 8, 21,
    13, 37, 63, 45, 6, 51, 30, 47, 58, 7, 22, 12, 23, 60, 0, 35, 25, 42, 54, 49, 31, 40, 17, 52, 14,
    4, 33, 16, 3, 56, 10, 29, 59, 46, 28, 61, 36, 24, 44,
  ];
  const data = Uint8Array.from(ranks, (rank) => rank * 4 + 2);
  const texture = new THREE.DataTexture(data, 8, 8, THREE.RedFormat);
  texture.needsUpdate = true;
  return texture;
}

/** View-space CSM inputs shared by particle vertices and volumetric integration. */
export class WorldSunCascades {
  private readonly shadowMatrices: THREE.Matrix4[];
  private readonly shadowMaps: (THREE.DepthTexture | null)[];
  private readonly shadowEnd: Float32Array;
  private readonly shadowBias: Float32Array;
  readonly uniforms;

  constructor(tier: LookQualitySpec) {
    this.shadowMatrices = Array.from({ length: tier.csmCascades }, () => new THREE.Matrix4());
    this.shadowMaps = Array.from({ length: tier.csmCascades }, () => null);
    this.shadowEnd = new Float32Array(tier.csmCascades);
    this.shadowBias = new Float32Array(tier.csmCascades);
    this.uniforms = {
      tSunDepth: { value: this.shadowMaps },
      uShadowMatrix: { value: this.shadowMatrices },
      uShadowEnd: { value: this.shadowEnd },
      uShadowBias: { value: this.shadowBias },
      uShadowCount: { value: 0 },
    };
  }

  get compare(): boolean {
    return this.shadowMaps[0]?.compareFunction != null;
  }

  sync(csm: ThreeCsm | null, camera: THREE.Camera): number {
    const view = camera as THREE.PerspectiveCamera | THREE.OrthographicCamera;
    const extent = csm ? Math.min(csm.maxFar, view.far) - view.near : 0;
    const count = Math.min(csm?.lights.length ?? 0, this.shadowMaps.length);
    let ready = 0;
    this.shadowMaps.fill(null);
    for (let i = 0; i < count; i++) {
      const shadow = csm!.lights[i]!.shadow;
      const depth = shadow.map?.depthTexture;
      if (!depth) break;
      this.shadowMaps[i] = depth;
      this.shadowMatrices[i]!.multiplyMatrices(shadow.matrix, camera.matrixWorld);
      this.shadowEnd[i] = csm!.breaks[i]! * extent;
      const compare = depth.compareFunction != null;
      this.shadowBias[i] = camera.reversedDepth && !compare ? -shadow.bias : shadow.bias;
      ready++;
    }
    this.uniforms.uShadowCount.value = ready;
    return ready;
  }
}

export class WorldVolumetrics {
  private readonly integrate: THREE.ShaderMaterial;
  private readonly blueNoise = createVolumeBlueNoise();
  private readonly halos: VolumeHaloRanking;
  private readonly cascades: WorldSunCascades;
  private readonly sunDir = new THREE.Vector3();
  private readonly sunRadiance = new THREE.Color();
  private lastCameraId: number | undefined;
  private frame = 0;
  private volume: THREE.WebGLRenderTarget | null = null;
  private readonly sourceSize = new THREE.Vector2();

  constructor(private readonly tier: LookQualitySpec) {
    this.halos = new VolumeHaloRanking(tier.haloLightsMax);
    this.cascades = new WorldSunCascades(tier);
    const shaders = threeAdapter().shaders;
    this.integrate = createPostMaterial(
      'AshfoxVolumetrics',
      shaders.worldVolumeFrag,
      {
        tVolumeDepth: { value: null },
        tBlueNoise: { value: this.blueNoise },
        ...this.cascades.uniforms,
        uVolumeProjectionInverse: { value: null },
        uVolumeReversedDepth: { value: false },
        uVolumeCameraHeight: { value: new THREE.Vector4() },
        uExtinction: { value: 0 },
        uHeightFalloff: { value: 0 },
        uSunDirection: { value: this.sunDir },
        uSunRadiance: { value: this.sunRadiance },
        uJitterPhase: { value: 0 },
        uHaloCount: { value: 0 },
        uHaloSphere: { value: this.halos.getPositions() },
        uHaloRadiance: { value: this.halos.getRadiances() },
      },
      {
        ASHFOX_VOLUME_CASCADES: tier.csmCascades,
        ASHFOX_VOLUME_STEPS: tier.volumetricSteps,
        ASHFOX_VOLUME_HALOS: tier.haloLightsMax,
        ASHFOX_VOLUME_ANISOTROPY: VOLUMETRIC.anisotropy,
      },
    );
  }

  private syncInputs(camera: THREE.Camera, lighting: WorldVolumeLighting): void {
    const u = this.integrate.uniforms;
    this.sunDir.copy(lighting.lightDir).transformDirection(camera.matrixWorldInverse);
    this.sunRadiance.copy(lighting.sunColor).multiplyScalar(lighting.sunPower);
    const m = camera.matrixWorld.elements;
    u.uVolumeCameraHeight!.value.set(m[1], m[5], m[9], m[13] - lighting.referenceHeight);
    u.uExtinction!.value = lighting.fogDensity * VOLUMETRIC.extinctionScale;
    u.uHeightFalloff!.value = lighting.heightFalloff;
    u.uHaloCount!.value = this.halos.size;
    if (this.lastCameraId !== camera.id) {
      this.lastCameraId = camera.id;
      this.frame = 0;
    }
    u.uJitterPhase!.value = (this.frame + 0.5) / VOLUMETRIC.jitterSequenceLength;
    this.frame = (this.frame + 1) % VOLUMETRIC.jitterSequenceLength;
  }

  private ensureTarget(width: number, height: number): void {
    if (this.sourceSize.x === width && this.sourceSize.y === height) return;
    this.sourceSize.set(width, height);
    this.volume?.dispose();
    this.volume = postTarget(width, height, this.tier.volumetricScale);
  }

  render(
    renderer: THREE.WebGLRenderer,
    source: THREE.WebGLRenderTarget,
    camera: THREE.Camera,
    lighting: WorldVolumeLighting | undefined,
    draw: DrawWorldPost,
  ): THREE.Texture | undefined {
    if (!source.depthTexture || !lighting || lighting.fogDensity <= 0) return;
    this.halos.select(camera, lighting);
    const shadows = this.cascades.sync(
      lighting.sunPower > 0 && renderer.shadowMap?.enabled ? lighting.csm : null,
      camera,
    );
    setPostDefine(this.integrate, 'ASHFOX_SHADOW_COMPARE', this.cascades.compare);
    if (!shadows && !this.halos.size) return;
    this.ensureTarget(source.width, source.height);
    this.syncInputs(camera, lighting);
    const uniforms = this.integrate.uniforms;
    uniforms.tVolumeDepth!.value = source.depthTexture;
    uniforms.uVolumeProjectionInverse!.value = camera.projectionMatrixInverse;
    uniforms.uVolumeReversedDepth!.value = camera.reversedDepth;
    draw(this.integrate, this.volume);
    return this.volume!.texture;
  }

  dispose(): void {
    this.volume?.dispose();
    this.blueNoise.dispose();
    this.integrate.dispose();
  }
}
