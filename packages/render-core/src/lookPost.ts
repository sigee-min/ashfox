import * as THREE from 'three';
import type { LookQualityTier } from '../../../packages/library/sdk/spec/look';
import {
  AshfoxPostGraph,
  type PostFrameStats,
  type PostRenderOptions,
} from '../../../packages/library/sdk/three/adapters/v185';

const findSceneFilmGrade = (object: THREE.Object3D): PostRenderOptions['filmGrade'] | undefined => {
  if (!object.visible) return undefined;
  const grade = (
    object.userData as {
      worldMeta?: { atmosphere?: { grade?: PostRenderOptions['filmGrade'] } };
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

  constructor(
    renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    tier: LookQualityTier = 'high',
  ) {
    this.post = new AshfoxPostGraph(renderer, tier);
  }

  getStats(): PostFrameStats {
    return this.post.getStats();
  }

  private resolveOptions(options?: PostRenderOptions) {
    const filmGrade = options?.filmGrade ?? findSceneFilmGrade(this.scene);
    return filmGrade && !options?.filmGrade ? { ...options, filmGrade } : options;
  }

  prewarm(camera: THREE.PerspectiveCamera, options?: PostRenderOptions): Promise<void> {
    return this.post.prewarm(this.scene, camera, this.resolveOptions(options));
  }

  render(camera: THREE.PerspectiveCamera, options?: PostRenderOptions): void {
    this.post.render(this.scene, camera, this.resolveOptions(options));
  }

  dispose(): void {
    this.post.dispose();
  }
}
