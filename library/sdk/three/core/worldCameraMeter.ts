import * as THREE from 'three';
import type { ResolvedCamera } from '../../spec/camera';
import { threeAdapter } from './adapter';
import { createPostMaterial, postTarget, type DrawWorldPost } from './worldPostDraw';

// Meter and EV history use two HalfFloat channels each.
const EV_BYTES = 4;
const EV_HISTORY_COUNT = 2;
const METER_TILE = 4;
export const EXPOSURE_FIXED_BYTES = EV_HISTORY_COUNT * EV_BYTES;
export const exposureBytesPerPixel = (scale: number): number => EV_BYTES * scale ** 2;

export class WorldCameraMeter {
  private readonly meter = createPostMaterial(
    'AshfoxExposureMeter',
    threeAdapter().shaders.worldExposureMeter,
    {
      tQuarterBloom: { value: null },
      uMeterSize: { value: new THREE.Vector2() },
      uCenterWeighted: { value: 0 },
    },
    { ASHFOX_METER_TILE: METER_TILE },
  );
  private readonly adapt = createPostMaterial(
    'AshfoxExposureAdapt',
    threeAdapter().shaders.worldExposureAdapt,
    {
      tExposureMeter: { value: null },
      tPreviousEv: { value: null },
      uDelta: { value: 0 },
      uEvRange: { value: new THREE.Vector2() },
      uEvSpeed: { value: new THREE.Vector2() },
      uHasHistory: { value: false },
    },
  );
  private readonly history = Array.from({ length: EV_HISTORY_COUNT }, () =>
    postTarget(1, 1, 1, 1, THREE.RGFormat, THREE.NearestFilter),
  );
  private measure: THREE.WebGLRenderTarget | null = null;
  private written = 0;

  setSize(width: number, height: number, scale: number): void {
    this.measure?.dispose();
    this.meter.precision = 'mediump';
    const w = Math.max(1, Math.floor(width * scale));
    const h = Math.max(1, Math.floor(height * scale));
    this.meter.uniforms.uMeterSize!.value.set(w, h);
    this.measure = postTarget(
      Math.ceil(w / METER_TILE),
      Math.ceil(h / METER_TILE),
      1,
      1,
      THREE.RGFormat,
    );
  }

  render(
    draw: DrawWorldPost,
    quarter: THREE.Texture,
    exposure: ResolvedCamera['exposure'],
    dt: number,
  ): THREE.Texture {
    const target = this.measure!;
    const meter = this.meter.uniforms;
    meter.tQuarterBloom!.value = quarter;
    meter.uCenterWeighted!.value = Number(exposure.metering === 'center_weighted');
    draw(this.meter, target);

    const previous = this.history[this.written % EV_HISTORY_COUNT]!;
    const next = this.history[(this.written + 1) % EV_HISTORY_COUNT]!;
    const adapt = this.adapt.uniforms;
    adapt.tExposureMeter!.value = target.texture;
    adapt.tPreviousEv!.value = previous.texture;
    adapt.uDelta!.value = dt;
    adapt.uEvRange!.value.set(exposure.minEv, exposure.maxEv);
    adapt.uEvSpeed!.value.set(exposure.brightenEvPerSec, exposure.darkenEvPerSec);
    adapt.uHasHistory!.value = this.written !== 0;
    draw(this.adapt, next);
    this.written++;
    return next.texture;
  }

  dispose(): void {
    this.measure?.dispose();
    for (const target of this.history) target.dispose();
    this.meter.dispose();
    this.adapt.dispose();
  }
}
