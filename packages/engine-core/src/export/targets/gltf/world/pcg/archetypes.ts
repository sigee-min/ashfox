/**
 * Content-addressed DSL structure variant exporter: emits each unique exterior
 * shell once with sockets and collision specs, separates `interior_props` GLBs
 * compatible with #3453, and binds placements with aligned skirts and collision.
 */

import {
  pcgComparePlacement,
  type PcgCollisionSpec,
  type PcgInteriorPropRef,
  type PcgPlacement,
} from '../../../../../../../library/sdk/spec/pcgPlacement';
import {
  encodePcgCanonicalJson,
  pcgNormZero,
  pcgSha256Hex,
  type PcgQuat,
  type PcgVec3,
} from '../../../../../../../library/sdk/spec/pcgTile';
import type {
  ArchetypeCandidate,
  SkirtDescriptor,
} from '../../../../../compiler/world/pcg/foundations';
import type { PcgLandmarkInput } from './pyramid';
import {
  digestAddressedPath,
  encodeSingleMeshGlb,
  type PcgArtifactSink,
  type PcgGlbMeshInput,
} from './artifacts';

export interface PcgArchetypeSocket {
  readonly id: string;
  readonly position: PcgVec3;
  readonly normal: PcgVec3;
  readonly kind: 'door' | 'window' | 'mount' | 'utility';
}

export type PcgMeshPrimitiveData = PcgGlbMeshInput;

export interface PcgInteriorPropSource {
  readonly id: string;
  readonly maxDistanceM: number;
  readonly mesh: PcgMeshPrimitiveData;
  readonly localPosition?: PcgVec3;
}

export interface PcgArchetypeSource {
  readonly archetypeId: string;
  readonly variantId: number;
  readonly exterior: PcgMeshPrimitiveData;
  readonly interiorProps?: readonly PcgInteriorPropSource[];
  readonly sockets?: readonly PcgArchetypeSocket[];
  readonly collision?: PcgCollisionSpec;
  readonly boundsMin: PcgVec3;
  readonly boundsMax: PcgVec3;
  readonly proxyColor?: PcgVec3;
  readonly proxyMaterialId?: number;
}

export interface PcgInteriorPropArtifact {
  readonly id: string;
  readonly archetypeHash: string;
  readonly path: string;
  readonly glb: Uint8Array;
  readonly digest: string;
  readonly maxDistanceM: number;
}

export interface PcgArchetypeArtifact {
  readonly archetypeHash: string;
  readonly archetypeId: string;
  readonly variantId: number;
  readonly exteriorPath: string;
  readonly exteriorGlb: Uint8Array;
  readonly exteriorDigest: string;
  readonly sockets: readonly PcgArchetypeSocket[];
  readonly collision: PcgCollisionSpec;
  readonly boundsMin: PcgVec3;
  readonly boundsMax: PcgVec3;
  readonly proxyColor: PcgVec3;
  readonly proxyMaterialId: number;
  readonly interiorProps: readonly PcgInteriorPropArtifact[];
}

export interface PcgArchetypeRegistry {
  readonly byHash: ReadonlyMap<string, PcgArchetypeArtifact>;
  readonly byVariantKey: ReadonlyMap<string, PcgArchetypeArtifact>;
  readonly uniqueExteriorCount: number;
  readonly uniqueInteriorPropCount: number;
}

const variantKey = (archetypeId: string, variantId: number): string =>
  `${archetypeId}#${variantId}`;

const sortSockets = (
  sockets: readonly PcgArchetypeSocket[] | undefined,
): readonly PcgArchetypeSocket[] =>
  [...(sockets ?? [])]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((s) => ({
      id: s.id,
      kind: s.kind,
      position: [
        pcgNormZero(s.position[0]),
        pcgNormZero(s.position[1]),
        pcgNormZero(s.position[2]),
      ],
      normal: [pcgNormZero(s.normal[0]), pcgNormZero(s.normal[1]), pcgNormZero(s.normal[2])],
    }));

const normalizeCollision = (src: PcgArchetypeSource): PcgCollisionSpec =>
  src.collision
    ? {
        mode: src.collision.mode,
        boundsMin: [
          pcgNormZero(src.collision.boundsMin[0]),
          pcgNormZero(src.collision.boundsMin[1]),
          pcgNormZero(src.collision.boundsMin[2]),
        ],
        boundsMax: [
          pcgNormZero(src.collision.boundsMax[0]),
          pcgNormZero(src.collision.boundsMax[1]),
          pcgNormZero(src.collision.boundsMax[2]),
        ],
      }
    : {
        mode: 'aabb',
        boundsMin: [
          pcgNormZero(src.boundsMin[0]),
          pcgNormZero(src.boundsMin[1]),
          pcgNormZero(src.boundsMin[2]),
        ],
        boundsMax: [
          pcgNormZero(src.boundsMax[0]),
          pcgNormZero(src.boundsMax[1]),
          pcgNormZero(src.boundsMax[2]),
        ],
      };

const compileInteriorProps = (
  archetypeId: string,
  props: readonly PcgInteriorPropSource[] | undefined,
  seenPaths: Map<string, PcgInteriorPropArtifact>,
): readonly PcgInteriorPropArtifact[] => {
  const ordered = [...(props ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const out: PcgInteriorPropArtifact[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const p = ordered[i]!;
    if (i > 0 && ordered[i - 1]!.id === p.id) {
      throw new Error(`PCG archetype '${archetypeId}' has duplicate interior prop '${p.id}'`);
    }
    if (!Number.isFinite(p.maxDistanceM) || p.maxDistanceM <= 0) {
      throw new Error(`PCG interior prop '${p.id}' requires positive maxDistanceM`);
    }
    const glb = encodeSingleMeshGlb(
      `${p.id}_interior_props`,
      p.mesh,
      {
        ashfoxRole: 'interior_props',
        ashfoxCastShadow: false,
        cullDistanceM: p.maxDistanceM,
        castShadowInWorld: false,
      },
      p.localPosition,
    );
    const digest = pcgSha256Hex(glb);
    const path = digestAddressedPath('interior_props', digest, 'glb');
    const existing = seenPaths.get(digest);
    if (existing) {
      out.push({ ...existing, id: p.id, maxDistanceM: p.maxDistanceM });
    } else {
      const art: PcgInteriorPropArtifact = {
        id: p.id,
        archetypeHash: digest,
        path,
        glb,
        digest,
        maxDistanceM: p.maxDistanceM,
      };
      seenPaths.set(digest, art);
      out.push(art);
    }
  }
  return out;
};

/**
 * Compiles DSL structure variants once into content-addressed exterior GLBs and
 * separate `interior_props` GLBs compatible with #3453. Identical content shares one blob.
 */
export const compilePcgArchetypeRegistry = (
  sources: readonly PcgArchetypeSource[],
): PcgArchetypeRegistry => {
  const ordered = [...sources].sort(
    (a, b) =>
      (a.archetypeId < b.archetypeId ? -1 : a.archetypeId > b.archetypeId ? 1 : 0) ||
      a.variantId - b.variantId,
  );
  const byHash = new Map<string, PcgArchetypeArtifact>();
  const byVariantKey = new Map<string, PcgArchetypeArtifact>();
  const uniqueProps = new Map<string, PcgInteriorPropArtifact>();
  for (const src of ordered) {
    const key = variantKey(src.archetypeId, src.variantId);
    if (byVariantKey.has(key)) {
      throw new Error(`PCG duplicate archetype variant '${key}'`);
    }
    const sockets = sortSockets(src.sockets);
    const collision = normalizeCollision(src);
    const interiorProps = compileInteriorProps(src.archetypeId, src.interiorProps, uniqueProps);
    const exteriorGlb = encodeSingleMeshGlb('structure_exterior', src.exterior, {
      ashfoxRole: 'structure_exterior',
      ashfoxSockets: sockets,
      ashfoxCollision: collision,
      ashfoxInteriorPropCount: interiorProps.length,
    });
    const exteriorDigest = pcgSha256Hex(exteriorGlb);
    const exteriorPath = digestAddressedPath('archetypes', exteriorDigest, 'glb');
    const archetypeHash = pcgSha256Hex(
      encodePcgCanonicalJson({
        exteriorDigest,
        sockets,
        collision,
        boundsMin: src.boundsMin,
        boundsMax: src.boundsMax,
        interior: interiorProps.map((p) => [p.id, p.digest, p.maxDistanceM]),
      }),
    );
    const existing = byHash.get(archetypeHash);
    if (existing) {
      byVariantKey.set(key, existing);
      continue;
    }
    const artifact: PcgArchetypeArtifact = {
      archetypeHash,
      archetypeId: src.archetypeId,
      variantId: src.variantId,
      exteriorPath,
      exteriorGlb,
      exteriorDigest,
      sockets,
      collision,
      boundsMin: [
        pcgNormZero(src.boundsMin[0]),
        pcgNormZero(src.boundsMin[1]),
        pcgNormZero(src.boundsMin[2]),
      ],
      boundsMax: [
        pcgNormZero(src.boundsMax[0]),
        pcgNormZero(src.boundsMax[1]),
        pcgNormZero(src.boundsMax[2]),
      ],
      proxyColor: src.proxyColor ?? [0.68, 0.65, 0.6],
      proxyMaterialId: src.proxyMaterialId ?? 1,
      interiorProps,
    };
    byHash.set(archetypeHash, artifact);
    byVariantKey.set(key, artifact);
  }
  return {
    byHash,
    byVariantKey,
    uniqueExteriorCount: byHash.size,
    uniqueInteriorPropCount: uniqueProps.size,
  };
};

/** Streams every unique archetype exterior and `interior_props` GLB not yet emitted. */
export const emitArchetypeBlobs = async (
  registry: PcgArchetypeRegistry,
  alreadyEmitted: ReadonlySet<string>,
  sink: PcgArtifactSink,
  signal?: AbortSignal,
): Promise<{ readonly emittedHashes: ReadonlySet<string>; readonly emittedBytes: number }> => {
  const next = new Set(alreadyEmitted);
  const emittedProps = new Set<string>();
  let emittedBytes = 0;
  const hashes = [...registry.byHash.keys()].sort();
  for (const hash of hashes) {
    if (next.has(hash)) continue;
    const art = registry.byHash.get(hash)!;
    await sink.write(art.exteriorPath, art.exteriorGlb, art.exteriorDigest, signal);
    emittedBytes += art.exteriorGlb.byteLength;
    for (const prop of art.interiorProps) {
      if (emittedProps.has(prop.digest)) continue;
      await sink.write(prop.path, prop.glb, prop.digest, signal);
      emittedProps.add(prop.digest);
      emittedBytes += prop.glb.byteLength;
    }
    next.add(hash);
  }
  return { emittedHashes: next, emittedBytes };
};

const findArchetypeForCandidate = (
  registry: PcgArchetypeRegistry,
  cand: ArchetypeCandidate | undefined,
  placement: PcgPlacement,
): PcgArchetypeArtifact | undefined => {
  if (!cand) return undefined;
  const exact = registry.byVariantKey.get(variantKey(cand.archetypeId, placement.variantId));
  if (exact) return exact;
  return registry.byVariantKey.get(variantKey(cand.archetypeId, 0));
};

/**
 * Binds tile placements to real content-addressed archetypes, aligns collision bottom
 * with terrain skirt depth, attaches sorted `interior_props` refs, and projects
 * shared exterior proxies for HLOD ancestors (never baked into terrain meshes).
 */
export const bindPlacementsToArchetypes = (
  placements: readonly PcgPlacement[],
  candidates: readonly ArchetypeCandidate[],
  skirts: readonly SkirtDescriptor[],
  registry: PcgArchetypeRegistry,
  cellSizeM: number,
): {
  readonly placements: readonly PcgPlacement[];
  readonly landmarks: readonly PcgLandmarkInput[];
} => {
  const candById = new Map<string, ArchetypeCandidate>();
  for (const c of candidates) {
    if (!candById.has(c.parcelId)) candById.set(c.parcelId, c);
  }
  const skirtById = new Map<string, SkirtDescriptor>(skirts.map((s) => [s.id, s]));
  const bound: PcgPlacement[] = [];
  const landmarks: PcgLandmarkInput[] = [];
  for (const p of placements) {
    const art = findArchetypeForCandidate(registry, candById.get(p.id), p);
    const skirt = skirtById.get(p.id);
    const skirtDepth = skirt ? Math.max(0, skirt.baseY - skirt.skirtBottomY) : p.skirt;
    if (!art) {
      bound.push(p);
      continue;
    }
    const interiorPropsRefs: PcgInteriorPropRef[] = art.interiorProps.map((ip) => ({
      id: ip.id,
      archetypeHash: ip.archetypeHash,
      path: ip.path,
      maxDistanceM: ip.maxDistanceM,
    }));
    const collision: PcgCollisionSpec = {
      mode: art.collision.mode,
      boundsMin: [
        pcgNormZero(art.collision.boundsMin[0]),
        pcgNormZero(Math.min(art.collision.boundsMin[1], -skirtDepth)),
        pcgNormZero(art.collision.boundsMin[2]),
      ],
      boundsMax: [
        pcgNormZero(art.collision.boundsMax[0]),
        pcgNormZero(art.collision.boundsMax[1]),
        pcgNormZero(art.collision.boundsMax[2]),
      ],
    };
    bound.push({
      ...p,
      archetypeHash: art.archetypeHash,
      skirt: pcgNormZero(skirtDepth),
      collision,
      interiorPropsRefs,
    });
    const wx = p.ownerCell[0] * cellSizeM + p.localTransform.position[0];
    const wz = p.ownerCell[1] * cellSizeM + p.localTransform.position[2];
    landmarks.push({
      id: p.id,
      x: wx,
      z: wz,
      widthM: Math.max(1, (art.boundsMax[0] - art.boundsMin[0]) * p.localTransform.scale[0]),
      depthM: Math.max(1, (art.boundsMax[2] - art.boundsMin[2]) * p.localTransform.scale[2]),
      baseY: p.localTransform.position[1],
      heightM: Math.max(1, (art.boundsMax[1] - art.boundsMin[1]) * p.localTransform.scale[1]),
      color: art.proxyColor,
      materialId: art.proxyMaterialId,
    });
  }
  bound.sort(pcgComparePlacement);
  landmarks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { placements: bound, landmarks };
};

const rotateVecByQuat = (v: PcgVec3, q: PcgQuat): PcgVec3 => {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    pcgNormZero(vx + qw * tx + (qy * tz - qz * ty)),
    pcgNormZero(vy + qw * ty + (qz * tx - qx * tz)),
    pcgNormZero(vz + qw * tz + (qx * ty - qy * tx)),
  ];
};

/** Transforms an archetype local socket (e.g. door) into exact world coordinates for alignment checks. */
export const resolvePlacementSocketWorld = (
  placement: PcgPlacement,
  cellSizeM: number,
  socket: PcgArchetypeSocket,
): { readonly position: PcgVec3; readonly normal: PcgVec3 } => {
  const scaled: PcgVec3 = [
    socket.position[0] * placement.localTransform.scale[0],
    socket.position[1] * placement.localTransform.scale[1],
    socket.position[2] * placement.localTransform.scale[2],
  ];
  const rotated = rotateVecByQuat(scaled, placement.rotation);
  const ox = placement.ownerCell[0] * cellSizeM + placement.localTransform.position[0];
  const oy = placement.localTransform.position[1];
  const oz = placement.ownerCell[1] * cellSizeM + placement.localTransform.position[2];
  return {
    position: [
      pcgNormZero(ox + rotated[0]),
      pcgNormZero(oy + rotated[1]),
      pcgNormZero(oz + rotated[2]),
    ],
    normal: rotateVecByQuat(socket.normal, placement.rotation),
  };
};
