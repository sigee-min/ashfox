import * as THREE from 'three';
import type { LookQualityTier } from '../../../packages/library/sdk/spec/look';
import type { PostDebugView, PostPassFlags } from '../../../packages/library/sdk/spec/post';
import {
  AshfoxPostGraph,
  type PostFrameStats,
} from '../../../packages/library/sdk/three/adapters/v185';

interface BeforeRenderSceneData {
  __ashfoxBeforeRender?: Array<
    (renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) => void
  >;
}

export interface LookPostRenderOptions {
  readonly transparent?: boolean;
  readonly exposureEv?: number;
  readonly surfaceWetness?: number;
  readonly puddleCoverage?: number;
  readonly envHorizon?: THREE.Color;
  readonly envZenith?: THREE.Color;
  readonly historyValid?: boolean;
  readonly cameraCut?: boolean;
  readonly passes?: Partial<PostPassFlags>;
  readonly debugView?: PostDebugView;
}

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

  render(camera: THREE.PerspectiveCamera, options?: LookPostRenderOptions): void {
    if (this.disposed) return;
    const ud = this.scene.userData as BeforeRenderSceneData;
    for (const hook of ud.__ashfoxBeforeRender ?? []) hook(this.renderer, this.scene, camera);

    const transparent = Boolean(options?.transparent);
    const sky = transparent ? this.scene.getObjectByName('ashfoxWorldSky') : undefined;
    const skyVisible = sky?.visible;
    if (sky) sky.visible = false;
    try {
      this.post.render(this.scene, camera, options);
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
