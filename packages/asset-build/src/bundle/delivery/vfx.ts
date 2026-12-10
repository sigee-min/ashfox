import { decodeUtf8, encodeUtf8, isClosedContractRecord } from '@ashfox/internal-contracts';
import { json } from '../../shared/digest';
import { BuildFailure, type Artifact } from '../contract';
import type {
  DeliveryArtifacts,
  DeliveryTarget,
  ProductByKind,
  ProductDeliveryStrategy,
} from './contract';

const vfxArtifactPaths = (name: string) => ({
  glb: `${name}.glb`,
  spec: `${name}.vfx.json`,
  flipbook: `${name}.flipbook.json`,
  bedrock: `${name}.bedrock`,
});

const particleTexturePath = (spec: unknown): string | null => {
  const effect = isClosedContractRecord(spec) ? spec.particle_effect : undefined;
  const description = isClosedContractRecord(effect) ? effect.description : undefined;
  const render = isClosedContractRecord(description)
    ? description.basic_render_parameters
    : undefined;
  return isClosedContractRecord(render) && typeof render.texture === 'string'
    ? `${render.texture}.png`
    : null;
};

/** The runtime spec has one baked burst per emitter, and Bedrock lowers one definition per emitter. */
export const hasVfxArtifacts = (name: string, files: ReadonlyMap<string, Uint8Array>): boolean => {
  const paths = vfxArtifactPaths(name);
  const specBytes = files.get(paths.spec);
  if (!specBytes || !files.has(paths.glb) || !files.has(paths.flipbook)) return false;
  const spec: unknown = JSON.parse(decodeUtf8(specBytes));
  if (!isClosedContractRecord(spec) || !Array.isArray(spec.bursts)) return false;
  const particles = [...files].filter(
    ([path]) => path.startsWith(`${paths.bedrock}/particles/`) && path.endsWith('.particle.json'),
  );
  if (particles.length !== spec.bursts.length) return false;
  const textures = new Set<string>();
  for (const [, bytes] of particles) {
    const texture = particleTexturePath(JSON.parse(decodeUtf8(bytes)));
    if (!texture || !files.has(`${paths.bedrock}/${texture}`)) return false;
    textures.add(texture);
  }
  return files.size === 3 + particles.length + textures.size;
};

const compileVfxArtifacts = (
  target: DeliveryTarget,
  product: ProductByKind['vfx'],
): DeliveryArtifacts => {
  if (target.format !== 'glb') throw new BuildFailure('export.format', target.name);
  const paths = vfxArtifactPaths(target.name);
  const files: Artifact[] = [
    { path: paths.glb, bytes: product.glb },
    { path: paths.spec, bytes: encodeUtf8(json(product.spec)) },
    { path: paths.flipbook, bytes: encodeUtf8(json(product.vfx.flipbookManifest)) },
  ];
  const root = paths.bedrock;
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
    const texture = particleTexturePath(particle.spec);
    if (!texture || !shipped.has(texture)) {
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
