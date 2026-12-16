import { ParticleMembership, particleQuad, particleMesh } from './worldParticlePass';
import { environment } from '../../content/environment';
import * as THREE from 'three';
import {
  WEATHER_TUNING,
  weatherResponse,
  WORLD_AMBIENT_TUNING,
  WEATHER_VOLUME,
  type WorldAmbientPreset,
} from '../../spec/ambient';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import {
  weatherRainTarget,
  weatherSnowTarget,
  type WetnessController,
  type WorldPrecipKind,
} from '../../spec/wetness';
import { threeAdapter } from './adapter';
import { refreshWorldTransform, WorldFrameClock } from './worldFrame';
import type { LifeGroundPoint } from './worldLifeWalk';
import { createWorldParticleBudget, type WorldParticleBudget } from './worldParticles';
import type {
  AshfoxWorldStateMeta,
  AshfoxWorldWeatherPreset,
  AshfoxWorldWeatherController,
  AshfoxWorldWeatherStats,
} from './worldTypes';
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
  readonly worldState?: AshfoxWorldStateMeta;
  readonly heightRange?: readonly [number, number];
  readonly queryColumnHeight?: WeatherOcclusionHeightQuery;
  readonly occlusionResolution?: number;
  readonly occlusionSpanM?: number;
}

export interface AshfoxWorldWeatherRuntimeController extends AshfoxWorldWeatherController {
  readonly occlusion: WeatherOcclusionMap;
  setProfile(profile: AshfoxWorldWeatherPreset): void;
  setOcclusionQuery(query: WeatherOcclusionHeightQuery | undefined): void;
}

const CALM_WIND: LifeGroundPoint = { x: WEATHER_TUNING.calmWindX, z: WEATHER_TUNING.calmWindZ };

interface WeatherLayer {
  readonly geometry: THREE.InstancedBufferGeometry;
  readonly material: THREE.ShaderMaterial;
  readonly mesh: THREE.Mesh;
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

function createWeatherLayer(name: string, shared: WeatherUniforms, mode: number): WeatherLayer {
  const { shaders } = threeAdapter();
  const geometry = particleQuad();
  const mesh = particleMesh(geometry, name, 6, false, {
    vertexShader: shaders.worldWeatherVert,
    fragmentShader: shaders.worldWeatherFrag,
    uniforms: Object.assign(THREE.UniformsUtils.clone(THREE.UniformsLib.fog), {
      uTime: shared.time,
      uSoftFade: { value: WEATHER_TUNING.defaultSoftFade },
      uMode: { value: mode },
      uIntensity: { value: 0 },
      uVolumeOrigin: shared.volumeOrigin,
      uVolumeSize: shared.volumeSize,
      uWind: shared.wind,
      uFallSpeed: { value: WEATHER_TUNING.rainFallSpeed },
      uWindCoupling: { value: WEATHER_TUNING.rainWindCoupling },
      uCurlStrength: { value: WEATHER_TUNING.rainCurlStrength },
      uSize: { value: new THREE.Vector2(WEATHER_TUNING.rainWidth, WEATHER_TUNING.rainHeight) },
      uColor: { value: new THREE.Color(WEATHER_TUNING.rainColorHex) },
      uAlpha: { value: WEATHER_TUNING.rainAlpha },
      uSkyTint: shared.skyTint,
      uOcclusionMap: shared.occlusionMap,
      uOcclusionBounds: shared.occlusionBounds,
      uOcclusionRange: shared.occlusionRange,
    }),
  });
  return { geometry, material: mesh.material, mesh };
}

function updateSkyTint(out: THREE.Vector3, timeStage: string, skyColor?: THREE.Color): void {
  const base =
    timeStage === 'night'
      ? WEATHER_TUNING.skyTintNightRgb
      : timeStage === 'dawn'
        ? WEATHER_TUNING.skyTintDawnRgb
        : timeStage === 'golden_hour'
          ? WEATHER_TUNING.skyTintGoldenHourRgb
          : undefined;
  let r = base ? base[0] : 1;
  let g = base ? base[1] : 1;
  let b = base ? base[2] : 1;
  if (skyColor) {
    const lum = Math.max(WEATHER_TUNING.skyTintMinLuma, 0.2126 * r + 0.7152 * g + 0.0722 * b);
    const k = WEATHER_TUNING.skyTintMix;
    r = r * (1 - k) + skyColor.r * lum * k;
    g = g * (1 - k) + skyColor.g * lum * k;
    b = b * (1 - k) + skyColor.b * lum * k;
  }
  out.set(r, g, b);
}

function applyPrecipPreset(
  mat: THREE.ShaderMaterial,
  kind: Exclude<WorldPrecipKind, 'none'>,
  preset: WorldAmbientPreset | undefined,
): void {
  const u = mat.uniforms;
  const w = WEATHER_TUNING;
  u.uSoftFade!.value = preset?.softFade ?? w.defaultSoftFade;
  const isRain = kind === 'rain';
  u.uMode!.value = isRain ? 0 : 1;
  u.uFallSpeed!.value = preset
    ? Math.min(isRain ? w.rainMaxBuoyancy : w.snowMaxBuoyancy, preset.buoyancy)
    : isRain
      ? w.rainFallSpeed
      : w.snowFallSpeed;
  u.uWindCoupling!.value =
    preset?.windCoupling ?? (isRain ? w.rainWindCoupling : w.snowWindCoupling);
  u.uCurlStrength!.value =
    preset?.curlStrength ?? (isRain ? w.rainCurlStrength : w.snowCurlStrength);
  const size = u.uSize!.value as THREE.Vector2;
  if (isRain) {
    size.set(
      preset ? Math.max(w.rainMinWidth, preset.sizeStart * w.rainWidthScale) : w.rainWidth,
      w.rainHeight,
    );
  } else {
    const s = preset?.sizeStart ?? w.snowSize;
    size.set(s, s);
  }
  (u.uColor!.value as THREE.Color).set(
    preset?.colorStart ?? (isRain ? w.rainColorHex : w.snowColorHex),
  );
  u.uAlpha!.value = preset?.alphaStart ?? (isRain ? w.rainAlpha : w.snowAlpha);
}

function applySplashPreset(
  mat: THREE.ShaderMaterial,
  preset: WorldAmbientPreset | undefined,
): void {
  const u = mat.uniforms;
  const w = WEATHER_TUNING;
  u.uSoftFade!.value = preset?.softFade ?? w.defaultSoftFade;
  u.uMode!.value = 2;
  const width = preset
    ? Math.max(w.splashMinWidth, preset.sizeStart * w.splashWidthScale)
    : w.splashWidth;
  (u.uSize!.value as THREE.Vector2).set(width, preset ? width * w.splashAspect : w.splashHeight);
  (u.uColor!.value as THREE.Color).set(preset?.colorStart ?? w.splashColorHex);
  u.uAlpha!.value = preset?.alphaStart ?? w.splashAlpha;
}

class WorldWeatherRuntime implements AshfoxWorldWeatherRuntimeController {
  readonly group: THREE.Group;
  readonly occlusion: WeatherOcclusionMap;
  private readonly membership: ParticleMembership;
  private readonly wetness: WetnessController;
  private readonly budget: WorldParticleBudget;
  private readonly unsubscribeBudget: () => void;
  private readonly presets: NonNullable<AshfoxWorldStateMeta['life']>['ambientPresets'];
  private readonly effects: Partial<Record<WorldPrecipKind, WorldAmbientPreset | null>> = {};
  private readonly impacts: Partial<Record<WorldPrecipKind, WorldAmbientPreset | null>> = {};
  private appliedImpact: WorldAmbientPreset | null | undefined = null;
  private readonly shared: WeatherUniforms;
  private readonly localScratch = new THREE.Vector3();
  private readonly invGroupScratch = new THREE.Matrix4();
  private tier: LookQualityTier;
  private tierSpec: LookQualitySpec;
  private precipLayer: WeatherLayer | undefined;
  private splashLayer: WeatherLayer | undefined;
  private ashIntensity = 0;
  private activeKind: WorldPrecipKind = 'none';
  private appliedKind: Exclude<WorldPrecipKind, 'none'> | '' = '';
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
    const state = options.worldState;
    this.presets = state?.life?.ambientPresets;
    const active = state?.weatherPresets[0];
    for (const profile of state?.weatherPresets ?? Object.values(environment.profiles))
      if (profile !== active) this.registerProfile(profile);
    if (active) this.setProfile(active);
    this.group = new THREE.Group();
    this.group.name = 'ashfoxWorldWeather';
    parent.add(this.group);
    this.membership = new ParticleMembership(this.group, true);
    this.occlusion = new WeatherOcclusionMap({
      resolution: options.occlusionResolution ?? WEATHER_OCCLUSION_RES,
      spanM: options.occlusionSpanM ?? WEATHER_OCCLUSION_SPAN_M,
      heightRange: options.heightRange,
      queryHeight: options.queryColumnHeight,
    });
    const [heightMin, heightSpan] = this.occlusion.getHeightRange();
    this.shared = {
      time: new WorldFrameClock(WORLD_AMBIENT_TUNING.weatherPeriodS),
      wind: { value: new THREE.Vector2(CALM_WIND.x, CALM_WIND.z) },
      volumeOrigin: {
        value: new THREE.Vector3(
          -WEATHER_VOLUME.width * 0.5,
          -WEATHER_VOLUME.belowCamera,
          -WEATHER_VOLUME.width * 0.5,
        ),
      },
      volumeSize: {
        value: new THREE.Vector3(WEATHER_VOLUME.width, WEATHER_VOLUME.height, WEATHER_VOLUME.width),
      },
      skyTint: { value: new THREE.Vector3(1, 1, 1) },
      occlusionMap: { value: null },
      occlusionBounds: { value: new THREE.Vector4(0, 0, 1 / this.occlusion.getSpanM(), 0) },
      occlusionRange: { value: new THREE.Vector2(heightMin, heightSpan) },
    };
    this.unsubscribeBudget = this.budget.subscribe(() => this.syncQualityFromBudget());
  }

  setQuality(nextTier: LookQualityTier): void {
    if (this.disposed) return;
    this.budget.setQuality(nextTier);
    this.syncQualityFromBudget();
  }

  private syncQualityFromBudget(): void {
    if (this.disposed || this.budget.tier === this.tier) return;
    this.tier = this.budget.tier;
    this.tierSpec = LOOK_QUALITY_TIERS[this.tier];
    if (!this.tierSpec.weatherSplashes) this.hideLayer(this.splashLayer);
    if (this.activeKind !== 'none' && this.effects[this.activeKind] !== null) {
      this.syncLayers(this.activeKind, this.activeIntensity);
    }
  }

  setProfile(row: AshfoxWorldWeatherPreset): void {
    this.registerProfile(row);
    this.ashIntensity = row.precipKind === 'ash' ? (row.precipIntensity ?? 1) : 0;
    const drops = row.precipKind === 'rain' ? (row.precipIntensity ?? 1) : 0;
    this.wetness.setTargetRain(weatherRainTarget(row), drops);
    this.wetness.setTargetSnow(weatherSnowTarget(row));
  }

  private registerProfile(row: AshfoxWorldWeatherPreset): void {
    const { precipKind, precipPreset } = row;
    if (precipKind === 'none') return;
    const effect = precipPreset === null ? null : this.presets?.[precipPreset];
    if (this.effects[precipKind] !== effect) this.appliedKind = '';
    this.effects[precipKind] = effect;
    const impact = weatherResponse(row)?.impact;
    this.impacts[precipKind] = impact ? this.presets?.[impact] : null;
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
    this.membership.update();
    this.resolvePrecipState(precipKindHint);
    if (this.activeKind === 'none' || this.effects[this.activeKind] === null) {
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
    this.membership.dispose();
    this.unsubscribeBudget();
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
    if (this.ashIntensity > WORLD_AMBIENT_TUNING.intensityEpsilon) {
      this.activeKind = 'ash';
      this.activeIntensity = this.ashIntensity;
      return;
    }
    const rain = this.wetness.getDropIntensity();
    const snow = this.wetness.getSnowIntensity();
    if (
      rain <= WORLD_AMBIENT_TUNING.intensityEpsilon &&
      snow <= WORLD_AMBIENT_TUNING.intensityEpsilon
    ) {
      this.activeKind = 'none';
      this.activeIntensity = 0;
      return;
    }
    const useSnow =
      (hint === 'snow' && snow > WORLD_AMBIENT_TUNING.intensityEpsilon) ||
      (!(hint === 'rain' && rain > WORLD_AMBIENT_TUNING.intensityEpsilon) && snow > rain);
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
      camX - WEATHER_VOLUME.width * 0.5,
      camY - WEATHER_VOLUME.belowCamera,
      camZ - WEATHER_VOLUME.width * 0.5,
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
    if (!this.precipLayer) {
      this.precipLayer = createWeatherLayer('ashfoxWorldWeather_precip', this.shared, 0);
      this.group.add(this.precipLayer.mesh);
    }
    if (needSplash && !this.splashLayer) {
      this.splashLayer = createWeatherLayer('ashfoxWorldWeather_splash', this.shared, 2);
      this.group.add(this.splashLayer.mesh);
    }
  }

  private syncLayers(kind: Exclude<WorldPrecipKind, 'none'>, intensity: number): void {
    const spec: LookQualitySpec = this.tierSpec;
    const desired = Math.max(1, Math.round(this.budget.weatherMax * intensity));
    const total = this.budget.reserveWeather(desired);
    if (total <= 0) {
      this.hideLayers();
      return;
    }
    const splashCount =
      this.impacts[kind] !== null && spec.weatherSplashes
        ? Math.min(
            WORLD_AMBIENT_TUNING.splashMaxCount,
            Math.floor(total * WORLD_AMBIENT_TUNING.splashShare),
          )
        : 0;
    const precipCount = Math.max(1, total - splashCount);
    this.ensureLayers(splashCount > 0);
    const impact = this.impacts[kind] ?? undefined;
    if (splashCount && this.splashLayer && this.appliedImpact !== impact) {
      applySplashPreset(this.splashLayer.material, impact);
      this.appliedImpact = impact;
    }
    if (this.appliedKind !== kind) {
      applyPrecipPreset(this.precipLayer!.material, kind, this.effects[kind] ?? undefined);
      this.appliedKind = kind;
    }
    this.precipLayer!.material.uniforms.uIntensity!.value = intensity;
    this.precipLayer!.geometry.instanceCount = precipCount;
    this.precipLayer!.mesh.visible = precipCount > 0;
    this.visibleParticles = precipCount;
    const showSplash = splashCount > 0 && Boolean(this.splashLayer);
    if (this.splashLayer) {
      this.splashLayer.material.uniforms.uIntensity!.value = showSplash ? intensity : 0;
      this.splashLayer.geometry.instanceCount = showSplash ? splashCount : 0;
      this.splashLayer.mesh.visible = showSplash;
    }
    this.visibleSplashes = showSplash ? splashCount : 0;
    this.drawCalls = showSplash ? 2 : 1;
  }
}

/** Camera-local rain/snow precipitation VFX with lazy top-down occlusion and splashes. */
export function createWorldWeatherController(
  parent: THREE.Object3D,
  options: AshfoxWorldWeatherOptions,
): AshfoxWorldWeatherRuntimeController {
  return new WorldWeatherRuntime(parent, options);
}
