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

  render(camera: THREE.PerspectiveCamera, options?: PostRenderOptions): void {
    const filmGrade = options?.filmGrade ?? findSceneFilmGrade(this.scene);
    this.post.render(
      this.scene,
      camera,
      filmGrade && !options?.filmGrade ? { ...options, filmGrade } : options,
    );
  }

  dispose(): void {
    this.post.dispose();
  }
}
