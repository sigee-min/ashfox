import { encodeUtf8 } from '@ashfox/internal-contracts';
import { json } from '../../shared/digest';
import { BuildFailure, type Artifact } from '../contract';
import type {
  DeliveryArtifacts,
  DeliveryTarget,
  ProductByKind,
  ProductDeliveryStrategy,
} from './contract';

const compileVfxArtifacts = (
  target: DeliveryTarget,
  product: ProductByKind['vfx'],
): DeliveryArtifacts => {
  if (target.format !== 'glb') throw new BuildFailure('export.format', target.name);
  const files: Artifact[] = [
    { path: `${target.name}.glb`, bytes: product.glb },
    { path: `${target.name}.vfx.json`, bytes: encodeUtf8(json(product.spec)) },
    { path: `${target.name}.flipbook.json`, bytes: encodeUtf8(json(product.vfx.flipbookManifest)) },
  ];
  const root = `${target.name}.bedrock`;
  const { particles, textures } = product.bedrock;
  for (const particle of particles) {
    files.push({ path: `${root}/${particle.path}`, bytes: encodeUtf8(json(particle.spec)) });
  }
  for (const texture of textures)
    files.push({ path: `${root}/${texture.path}`, bytes: texture.png });
  return { files };
};

/** Every texture a delivered Bedrock particle references must ship in the same pack fragment. */
const assertVfxGate = (targetName: string, product: ProductByKind['vfx']): void => {
  const shipped = new Set(product.bedrock.textures.map((t) => t.path));
  for (const particle of product.bedrock.particles) {
    const texture = `${particle.spec.particle_effect.description.basic_render_parameters.texture}.png`;
    if (!shipped.has(texture)) {
      throw new BuildFailure(
        'quality.gate',
        `VFX "${targetName}" Bedrock particle ${particle.path} references missing texture ${texture}`,
        3,
      );
    }
  }
};

export const vfxDeliveryStrategy: ProductDeliveryStrategy<ProductByKind['vfx']> = {
  kind: 'vfx',
  assertGate: assertVfxGate,
  compileArtifacts: compileVfxArtifacts,
  buildMetadata: (product) => ({
    durationSeconds: product.vfx.durationSeconds,
    fps: product.vfx.fps,
    drawCalls: product.vfx.stats.drawCalls,
    triangles: product.vfx.stats.triangles,
    particleCount: product.vfx.stats.particleCount,
  }),
};
