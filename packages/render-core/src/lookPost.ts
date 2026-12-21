import * as THREE from 'three';
import type { LookQualityTier } from '../../../packages/library/sdk/spec/look';
import type {
  AutoExposureConfig,
  ExposureMode,
  PostDebugView,
  PostFilmGrade,
  PostPassFlags,
} from '../../../packages/library/sdk/spec/post';
import {
  AshfoxPostGraph,
  type PostFrameStats,
} from '../../../packages/library/sdk/three/adapters/v185';
import type { Phase2ProducerBundle } from '../../../packages/library/sdk/three/core/temporalCamera/frameBindings';

interface BeforeRenderSceneData {
  __ashfoxBeforeRender?: Array<
    (renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) => void
  >;
}

export interface LookPostRenderOptions {
  readonly transparent?: boolean;
  readonly exposureEv?: number;
  readonly exposureMode?: ExposureMode;
  readonly autoExposure?: boolean | Partial<AutoExposureConfig>;
  readonly taa?: boolean;
  readonly dtSeconds?: number;
  readonly worldKey?: string;
  readonly invalidHistory?: boolean;
  readonly windTime?: number;
  readonly waveTime?: number;
  readonly surfaceWetness?: number;
  readonly puddleCoverage?: number;
  readonly rainIntensity?: number;
  readonly rippleTime?: number;
  readonly envHorizon?: THREE.Color;
  readonly envZenith?: THREE.Color;
  readonly envStorm?: number;
  readonly envCloudCover?: number;
  readonly envDaylight?: number;
  readonly historyValid?: boolean;
  readonly cameraCut?: boolean;
  readonly passes?: Partial<PostPassFlags>;
  readonly debugView?: PostDebugView;
  readonly producers?: Phase2ProducerBundle;
  readonly shaftIntensity?: number;
  readonly filmGrade?: Partial<PostFilmGrade>;
}

const findSceneFilmGrade = (object: THREE.Object3D): Partial<PostFilmGrade> | undefined => {
  if (!object.visible) return undefined;
  const grade = (
    object.userData as {
      worldMeta?: { atmosphere?: { grade?: Partial<PostFilmGrade> } };
    }
  )?.worldMeta?.atmosphere?.grade;
  if (grade) return grade;
  for (let i = 0; i < object.children.length; i += 1) {
    const found = findSceneFilmGrade(object.children[i]!);
    if (found) return found;
  }
  return undefined;
};

/** Canonical Look C render-core output wrapping the pooled Three.js WebGL2 post graph. */
export class LookPostOutput {
  private readonly post: AshfoxPostGraph;
  private disposed = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    tier: LookQualityTier = 'high',
  ) {
    this.post = new AshfoxPostGraph(renderer, tier);
  }

  setTier(tier: LookQualityTier): void {
    this.post.setTier(tier);
  }

  resetHistory(): void {
    this.post.resetHistory();
  }

  getStats(): PostFrameStats {
    return this.post.getStats();
  }

  readExposureState(): ReturnType<AshfoxPostGraph['readExposureState']> {
    return this.post.readExposureState();
  }

  render(camera: THREE.PerspectiveCamera, options?: LookPostRenderOptions): void {
    if (this.disposed) return;
    const ud = this.scene.userData as BeforeRenderSceneData;
    for (const hook of ud.__ashfoxBeforeRender ?? []) hook(this.renderer, this.scene, camera);

    const transparent = Boolean(options?.transparent);
    const sky = transparent ? this.scene.getObjectByName('ashfoxWorldSky') : undefined;
    const skyVisible = sky?.visible;
    if (sky) sky.visible = false;
    try {
      const filmGrade = options?.filmGrade ?? findSceneFilmGrade(this.scene);
      this.post.render(
        this.scene,
        camera,
        filmGrade && !options?.filmGrade ? { ...options, filmGrade } : options,
      );
    } finally {
      if (sky && skyVisible !== undefined) sky.visible = skyVisible;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.post.dispose();
  }
}
