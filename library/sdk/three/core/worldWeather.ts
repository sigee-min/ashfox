import * as THREE from 'three';
import type { WorldAmbientPreset, WorldAmbientPresetMap } from '../../spec/ambient';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import type { WetnessController, WorldPrecipKind } from '../../spec/wetness';
import { threeAdapter } from './adapter';
import { refreshWorldTransform, WorldFrameClock } from './worldFrame';
import type { LifeGroundPoint } from './worldLifeWalk';
import { createWorldParticleBudget, type WorldParticleBudget } from './worldParticles';
import type { AshfoxWorldWeatherController, AshfoxWorldWeatherStats } from './worldTypes';
import {
  WEATHER_OCCLUSION_RES,
  WEATHER_OCCLUSION_SPAN_M,
  WeatherOcclusionMap,
  type WeatherOcclusionHeightQuery,
} from './worldWeatherOcc';

export interface AshfoxWorldWeatherOptions {
  readonly quality?: LookQualityTier;
  readonly wetness: WetnessController;
  readonly particleBudget?: WorldParticleBudget;
  readonly presets?: WorldAmbientPresetMap;
  readonly heightRange?: readonly [number, number];
  readonly queryColumnHeight?: WeatherOcclusionHeightQuery;
  readonly occlusionResolution?: number;
  readonly occlusionSpanM?: number;
}

export interface AshfoxWorldWeatherRuntimeController extends AshfoxWorldWeatherController {
  readonly occlusion: WeatherOcclusionMap;
  setOcclusionQuery(query: WeatherOcclusionHeightQuery | undefined): void;
}

const VOLUME_XZ_M = 30;
const VOLUME_Y_M = 20;
const VOLUME_BELOW_CAM_M = 6;
const WEATHER_PERIOD_S = 3600;
const SPLASH_SHARE = 0.2;
const SPLASH_MAX_COUNT = 2048;
const INTENSITY_EPS = 1e-4;
const CALM_WIND: LifeGroundPoint = { x: 0.7, z: 0.3 };

const DEFAULT_RAIN = Object.freeze({
  color: '#c8dcf0',
  alpha: 0.48,
  fallSpeed: -14,
  windCoupling: 0.45,
  curlStrength: 0.05,
  width: 0.018,
  height: 0.55,
});
const DEFAULT_SNOW = Object.freeze({
  color: '#f4f8ff',
  alpha: 0.82,
  fallSpeed: -1.4,
  windCoupling: 0.85,
  curlStrength: 0.65,
  width: 0.085,
  height: 0.085,
});
const DEFAULT_SPLASH = Object.freeze({ color: '#e6f4fc', alpha: 0.75, width: 0.14, height: 0.1 });

interface WeatherLayer {
  geometry: THREE.InstancedBufferGeometry;
  readonly material: THREE.ShaderMaterial;
  readonly mesh: THREE.Mesh;
  capacity: number;
}

interface WeatherUniforms {
  readonly time: WorldFrameClock;
  readonly wind: { readonly value: THREE.Vector2 };
  readonly volumeOrigin: { readonly value: THREE.Vector3 };
  readonly volumeSize: { readonly value: THREE.Vector3 };
  readonly skyTint: { readonly value: THREE.Vector3 };
  readonly occlusionMap: { value: THREE.DataTexture | null };
  readonly occlusionBounds: { readonly value: THREE.Vector4 };
  readonly occlusionRange: { readonly value: THREE.Vector2 };
}

function hashSeed(index: number, channel: number): number {
  let x = Math.imul((index + 1) ^ 0x9e3779b9, 0x45d9f3b + channel * 0x119de1f3);
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function createWeatherGeometry(capacity: number): THREE.InstancedBufferGeometry {
  const safeCap = Math.max(1, capacity);
  const quad = new THREE.PlaneGeometry(2, 2);
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(quad.index);
  geometry.setAttribute('position', quad.attributes.position!);
  quad.dispose();
  const seeds = new Float32Array(safeCap * 4);
  for (let i = 0; i < safeCap; i += 1) {
    const base = i * 4;
    seeds[base] = hashSeed(i, 0);
    seeds[base + 1] = hashSeed(i, 1);
    seeds[base + 2] = hashSeed(i, 2);
    seeds[base + 3] = hashSeed(i, 3);
  }
  geometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
  geometry.instanceCount = 0;
  return geometry;
}

function createWeatherLayer(
  name: string,
  capacity: number,
  shared: WeatherUniforms,
  mode: number,
  renderOrder: number,
): WeatherLayer {
  const { shaders } = threeAdapter();
  const geometry = createWeatherGeometry(capacity);
  const material = new THREE.ShaderMaterial({
    vertexShader: shaders.worldWeatherVert,
    fragmentShader: shaders.worldWeatherFrag,
    uniforms: Object.assign(THREE.UniformsUtils.clone(THREE.UniformsLib.fog), {
      uTime: shared.time,
      uMode: { value: mode },
      uIntensity: { value: 0 },
      uVolumeOrigin: shared.volumeOrigin,
      uVolumeSize: shared.volumeSize,
      uWind: shared.wind,
      uFallSpeed: { value: DEFAULT_RAIN.fallSpeed },
      uWindCoupling: { value: DEFAULT_RAIN.windCoupling },
      uCurlStrength: { value: DEFAULT_RAIN.curlStrength },
      uSize: { value: new THREE.Vector2(DEFAULT_RAIN.width, DEFAULT_RAIN.height) },
      uColor: { value: new THREE.Color(DEFAULT_RAIN.color) },
      uAlpha: { value: DEFAULT_RAIN.alpha },
      uSkyTint: shared.skyTint,
      uOcclusionMap: shared.occlusionMap,
      uOcclusionBounds: shared.occlusionBounds,
      uOcclusionRange: shared.occlusionRange,
    }),
    fog: true,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.renderOrder = renderOrder;
  mesh.userData.ashfoxCastShadow = false;
  mesh.raycast = () => {};
  return { geometry, material, mesh, capacity: Math.max(1, capacity) };
}

function ensureLayerCapacity(layer: WeatherLayer, needed: number): void {
  if (needed <= layer.capacity) return;
  const old = layer.geometry;
  const next = createWeatherGeometry(needed);
  layer.geometry = next;
  layer.mesh.geometry = next;
  layer.capacity = Math.max(1, needed);
  old.dispose();
}

const STAGE_SKY_TINT: Readonly<Record<string, readonly [number, number, number]>> = {
  night: [0.22, 0.26, 0.36],
  dawn: [0.95, 0.82, 0.74],
  golden_hour: [1, 0.8, 0.58],
};

function updateSkyTint(out: THREE.Vector3, timeStage: string, skyColor?: THREE.Color): void {
  const base = STAGE_SKY_TINT[timeStage];
  let r = base ? base[0] : 1;
  let g = base ? base[1] : 1;
  let b = base ? base[2] : 1;
  if (skyColor) {
    const lum = Math.max(0.3, 0.2126 * r + 0.7152 * g + 0.0722 * b);
    r = r * 0.55 + skyColor.r * lum * 0.45;
    g = g * 0.55 + skyColor.g * lum * 0.45;
    b = b * 0.55 + skyColor.b * lum * 0.45;
  }
  out.set(r, g, b);
}

function applyPrecipPreset(
  mat: THREE.ShaderMaterial,
  kind: 'rain' | 'snow',
  preset: WorldAmbientPreset | undefined,
): void {
  const u = mat.uniforms;
  const color = u.uColor!.value as THREE.Color;
  const size = u.uSize!.value as THREE.Vector2;
  if (kind === 'rain') {
    u.uMode!.value = 0;
    u.uFallSpeed!.value = preset ? Math.min(-6, preset.buoyancy) : DEFAULT_RAIN.fallSpeed;
    u.uWindCoupling!.value = preset?.windCoupling ?? DEFAULT_RAIN.windCoupling;
    u.uCurlStrength!.value = preset?.curlStrength ?? DEFAULT_RAIN.curlStrength;
    size.set(
      preset ? Math.max(0.012, preset.sizeStart * 0.45) : DEFAULT_RAIN.width,
      DEFAULT_RAIN.height,
    );
    color.set(preset?.colorStart ?? DEFAULT_RAIN.color);
    u.uAlpha!.value = preset?.alphaStart ?? DEFAULT_RAIN.alpha;
    return;
  }
  u.uMode!.value = 1;
  u.uFallSpeed!.value = preset ? Math.min(-0.6, preset.buoyancy) : DEFAULT_SNOW.fallSpeed;
  u.uWindCoupling!.value = preset?.windCoupling ?? DEFAULT_SNOW.windCoupling;
  u.uCurlStrength!.value = preset?.curlStrength ?? DEFAULT_SNOW.curlStrength;
  const s = preset?.sizeStart ?? DEFAULT_SNOW.width;
  size.set(s, s);
  color.set(preset?.colorStart ?? DEFAULT_SNOW.color);
  u.uAlpha!.value = preset?.alphaStart ?? DEFAULT_SNOW.alpha;
}

function applySplashPreset(
  mat: THREE.ShaderMaterial,
  preset: WorldAmbientPreset | undefined,
): void {
  const u = mat.uniforms;
  u.uMode!.value = 2;
  const w = preset ? Math.max(0.08, preset.sizeStart * 1.4) : DEFAULT_SPLASH.width;
  (u.uSize!.value as THREE.Vector2).set(w, w * 0.72);
  (u.uColor!.value as THREE.Color).set(preset?.colorStart ?? DEFAULT_SPLASH.color);
  u.uAlpha!.value = preset?.alphaStart ?? DEFAULT_SPLASH.alpha;
}

class WorldWeatherRuntime implements AshfoxWorldWeatherRuntimeController {
  readonly group: THREE.Group;
  readonly occlusion: WeatherOcclusionMap;
  private readonly wetness: WetnessController;
  private readonly budget: WorldParticleBudget;
  private readonly presets: WorldAmbientPresetMap | undefined;
  private readonly shared: WeatherUniforms;
  private readonly localScratch = new THREE.Vector3();
  private readonly invGroupScratch = new THREE.Matrix4();
  private tier: LookQualityTier;
  private tierSpec: LookQualitySpec;
  private precipLayer: WeatherLayer | undefined;
  private splashLayer: WeatherLayer | undefined;
  private activeKind: WorldPrecipKind = 'none';
  private appliedKind: 'rain' | 'snow' | '' = '';
  private activeIntensity = 0;
  private visibleParticles = 0;
  private visibleSplashes = 0;
  private drawCalls = 0;
  private disposed = false;

  constructor(parent: THREE.Object3D, options: AshfoxWorldWeatherOptions) {
    this.budget =
      options.particleBudget ?? createWorldParticleBudget(options.quality ?? 'balanced');
    this.tier = this.budget.tier;
    this.tierSpec = LOOK_QUALITY_TIERS[this.tier];
    this.wetness = options.wetness;
    this.presets = options.presets;
    this.group = new THREE.Group();
    this.group.name = 'ashfoxWorldWeather';
    parent.add(this.group);
    this.occlusion = new WeatherOcclusionMap({
      resolution: options.occlusionResolution ?? WEATHER_OCCLUSION_RES,
      spanM: options.occlusionSpanM ?? WEATHER_OCCLUSION_SPAN_M,
      heightRange: options.heightRange,
      queryHeight: options.queryColumnHeight,
    });
    const [heightMin, heightSpan] = this.occlusion.getHeightRange();
    this.shared = {
      time: new WorldFrameClock(WEATHER_PERIOD_S),
      wind: { value: new THREE.Vector2(CALM_WIND.x, CALM_WIND.z) },
      volumeOrigin: {
        value: new THREE.Vector3(-VOLUME_XZ_M * 0.5, -VOLUME_BELOW_CAM_M, -VOLUME_XZ_M * 0.5),
      },
      volumeSize: { value: new THREE.Vector3(VOLUME_XZ_M, VOLUME_Y_M, VOLUME_XZ_M) },
      skyTint: { value: new THREE.Vector3(1, 1, 1) },
      occlusionMap: { value: null },
      occlusionBounds: { value: new THREE.Vector4(0, 0, 1 / this.occlusion.getSpanM(), 0) },
      occlusionRange: { value: new THREE.Vector2(heightMin, heightSpan) },
    };
  }

  setQuality(nextTier: LookQualityTier): void {
    if (this.disposed) return;
    this.budget.setQuality(nextTier);
    if (this.budget.tier === this.tier) return;
    this.tier = this.budget.tier;
    this.tierSpec = LOOK_QUALITY_TIERS[this.tier];
    if (!this.tierSpec.weatherSplashes && this.splashLayer) {
      this.splashLayer.geometry.instanceCount = 0;
      this.splashLayer.mesh.visible = false;
    }
  }

  setOcclusionQuery(query: WeatherOcclusionHeightQuery | undefined): void {
    if (!this.disposed) this.occlusion.setQueryHeight(query);
  }

  markOcclusionDirty(): void {
    if (!this.disposed) this.occlusion.markDirty();
  }

  isOccludedAt(wx: number, wy: number, wz: number): boolean {
    const local = this.worldToLocalPoint(wx, wy, wz, this.localScratch);
    return this.occlusion.isOccludedAt(local.x, local.y, local.z);
  }

  update(
    dt: number,
    timeStage: string,
    wind: LifeGroundPoint = CALM_WIND,
    camera?: THREE.Camera,
    skyColor?: THREE.Color,
    precipKindHint?: WorldPrecipKind,
  ): void {
    if (this.disposed) return;
    this.resolvePrecipState(precipKindHint);
    if (this.activeKind === 'none' || this.activeIntensity <= INTENSITY_EPS) {
      this.hideLayers();
      return;
    }
    const step = dt > 0 && Number.isFinite(dt) ? (dt > 1 ? 1 : dt) : 0;
    this.shared.time.advance(step);
    this.shared.wind.value.set(wind.x, wind.z);
    updateSkyTint(this.shared.skyTint.value, timeStage, skyColor);
    this.syncVolumeAndOcclusion(camera);
    this.syncLayers(this.activeKind, this.activeIntensity);
  }

  reset(): void {
    if (this.disposed) return;
    this.shared.time.value = 0;
    this.occlusion.reset();
    this.hideLayers();
  }

  getStats(): AshfoxWorldWeatherStats {
    const occ = this.occlusion.getStats();
    return {
      quality: this.tier,
      kind: this.activeKind,
      intensity: this.activeIntensity,
      maxParticles: this.tierSpec.weatherParticlesMax,
      splashesEnabled: this.tierSpec.weatherSplashes,
      visibleParticles: this.visibleParticles,
      visibleSplashes: this.visibleSplashes,
      drawCalls: this.drawCalls,
      occlusionAllocated: occ.allocated,
      occlusionUpdates: occ.updates,
      occlusion: occ,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.budget.reserveWeather(0);
    for (const layer of [this.precipLayer, this.splashLayer]) {
      layer?.geometry.dispose();
      layer?.material.dispose();
    }
    this.precipLayer = undefined;
    this.splashLayer = undefined;
    this.occlusion.dispose();
    this.group.removeFromParent();
    this.group.clear();
  }

  private resolvePrecipState(hint: WorldPrecipKind | undefined): void {
    const rain = this.wetness.getState().rainIntensity;
    const snow = this.wetness.getSnowIntensity();
    if (rain <= INTENSITY_EPS && snow <= INTENSITY_EPS) {
      this.activeKind = 'none';
      this.activeIntensity = 0;
      return;
    }
    const useSnow =
      (hint === 'snow' && snow > INTENSITY_EPS) ||
      (!(hint === 'rain' && rain > INTENSITY_EPS) && snow > rain);
    this.activeKind = useSnow ? 'snow' : 'rain';
    this.activeIntensity = useSnow ? snow : rain;
  }

  private hideLayer(layer: WeatherLayer | undefined): void {
    if (!layer) return;
    layer.geometry.instanceCount = 0;
    layer.mesh.visible = false;
  }

  private hideLayers(): void {
    this.budget.reserveWeather(0);
    this.hideLayer(this.precipLayer);
    this.hideLayer(this.splashLayer);
    this.visibleParticles = 0;
    this.visibleSplashes = 0;
    this.drawCalls = 0;
  }

  private worldToLocalPoint(wx: number, wy: number, wz: number, out: THREE.Vector3): THREE.Vector3 {
    refreshWorldTransform(this.group);
    this.invGroupScratch.copy(this.group.matrixWorld).invert();
    return out.set(wx, wy, wz).applyMatrix4(this.invGroupScratch);
  }

  private syncVolumeAndOcclusion(camera?: THREE.Camera): void {
    let camX = 0;
    let camY = 0;
    let camZ = 0;
    if (camera) {
      refreshWorldTransform(camera);
      const ce = camera.matrixWorld.elements;
      const local = this.worldToLocalPoint(ce[12]!, ce[13]!, ce[14]!, this.localScratch);
      camX = local.x;
      camY = local.y;
      camZ = local.z;
    }
    this.shared.volumeOrigin.value.set(
      camX - VOLUME_XZ_M * 0.5,
      camY - VOLUME_BELOW_CAM_M,
      camZ - VOLUME_XZ_M * 0.5,
    );
    this.occlusion.update(camX, camZ);
    this.shared.occlusionMap.value = this.occlusion.getTexture() ?? null;
    this.shared.occlusionBounds.value.set(
      this.occlusion.getOriginX(),
      this.occlusion.getOriginZ(),
      1 / this.occlusion.getSpanM(),
      0,
    );
    this.shared.occlusionRange.value.set(
      this.occlusion.getHeightMin(),
      this.occlusion.getHeightSpan(),
    );
  }

  private ensureLayers(needSplash: boolean): void {
    const maxP = this.budget.weatherMax;
    if (!this.precipLayer) {
      this.precipLayer = createWeatherLayer('ashfoxWorldWeather_precip', maxP, this.shared, 0, 6);
      this.group.add(this.precipLayer.mesh);
    } else {
      ensureLayerCapacity(this.precipLayer, maxP);
    }
    if (!needSplash) return;
    const splashCap = Math.min(SPLASH_MAX_COUNT, Math.max(1, Math.floor(maxP * SPLASH_SHARE)));
    if (!this.splashLayer) {
      this.splashLayer = createWeatherLayer(
        'ashfoxWorldWeather_splash',
        splashCap,
        this.shared,
        2,
        6,
      );
      applySplashPreset(this.splashLayer.material, this.presets?.splash);
      this.group.add(this.splashLayer.mesh);
    } else {
      ensureLayerCapacity(this.splashLayer, splashCap);
    }
  }

  private syncLayers(kind: 'rain' | 'snow', intensity: number): void {
    if (this.budget.tier !== this.tier) {
      this.tier = this.budget.tier;
      this.tierSpec = LOOK_QUALITY_TIERS[this.tier];
    }
    const spec: LookQualitySpec = this.tierSpec;
    const desired = Math.max(1, Math.round(this.budget.weatherMax * intensity));
    const total = this.budget.reserveWeather(desired);
    if (total <= 0) {
      this.hideLayers();
      return;
    }
    const splashCount =
      kind === 'rain' && spec.weatherSplashes
        ? Math.min(SPLASH_MAX_COUNT, Math.floor(total * SPLASH_SHARE))
        : 0;
    const precipCount = Math.max(1, total - splashCount);
    this.ensureLayers(splashCount > 0);
    if (this.appliedKind !== kind) {
      const preset = kind === 'rain' ? this.presets?.rain : this.presets?.snow;
      applyPrecipPreset(this.precipLayer!.material, kind, preset);
      this.appliedKind = kind;
    }
    this.precipLayer!.material.uniforms.uIntensity!.value = intensity;
    this.precipLayer!.geometry.instanceCount = precipCount;
    this.precipLayer!.mesh.visible = precipCount > 0;
    this.visibleParticles = precipCount;
    let draws = precipCount > 0 ? 1 : 0;
    const showSplash = splashCount > 0 && Boolean(this.splashLayer);
    if (this.splashLayer) {
      this.splashLayer.material.uniforms.uIntensity!.value = showSplash ? intensity : 0;
      this.splashLayer.geometry.instanceCount = showSplash ? splashCount : 0;
      this.splashLayer.mesh.visible = showSplash;
    }
    this.visibleSplashes = showSplash ? splashCount : 0;
    this.drawCalls = draws + (showSplash ? 1 : 0);
  }
}

/** Camera-local rain/snow precipitation VFX with lazy top-down occlusion and splashes. */
export function createWorldWeatherController(
  parent: THREE.Object3D,
  options: AshfoxWorldWeatherOptions,
): AshfoxWorldWeatherRuntimeController {
  return new WorldWeatherRuntime(parent, options);
}
