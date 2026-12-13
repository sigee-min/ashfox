import { modelSchemas } from '../../../../project/program/syntax/modelSchema';
import { MAX_TEXTURE_WORK } from '../../../../textures/limits';
import type {
  ProgramProperty,
  ProgramTextureChart,
} from '../../../../project/program/syntax/contract';
import type { Vec3 } from '../../../../model/identity';
import type { SceneObb } from './contract';
import { properties, type TextureExpressionContext } from './expressions';
import {
  sampleBudget,
  type PaintGrid,
  type TextureRegion,
  type TextureSceneContext,
} from './raster';
import { readBoundedRatio } from './ratio';
import { propertyIssue, type TextureReporter } from './report';
import { texelSurfaceAndNormal } from './scene';

type PatternStatement = Extract<ProgramTextureChart['statements'][number], { kind: 'pattern' }>;

const CONTACT_PROBE_OFFSET = 0.08;
const BENT_PROBE_OFFSET = 0.2;
const SURFACE_COST = 6;

const hasBackProbe = (owner: SceneObb): boolean => owner.planeBasis !== undefined;

const distanceToObb = (
  px: number,
  py: number,
  pz: number,
  obb: SceneObb,
  radius: number,
): number => {
  if (
    px < obb.aabbMin[0] - radius ||
    px > obb.aabbMax[0] + radius ||
    py < obb.aabbMin[1] - radius ||
    py > obb.aabbMax[1] + radius ||
    pz < obb.aabbMin[2] - radius ||
    pz > obb.aabbMax[2] + radius
  ) {
    return Infinity;
  }
  const dx0 = px - obb.center[0];
  const dy0 = py - obb.center[1];
  const dz0 = pz - obb.center[2];
  const dx = Math.max(
    0,
    Math.abs(dx0 * obb.ax[0] + dy0 * obb.ax[1] + dz0 * obb.ax[2]) - obb.half[0],
  );
  const dy = Math.max(
    0,
    Math.abs(dx0 * obb.ay[0] + dy0 * obb.ay[1] + dz0 * obb.ay[2]) - obb.half[1],
  );
  const dz = Math.max(
    0,
    Math.abs(dx0 * obb.az[0] + dy0 * obb.az[1] + dz0 * obb.az[2]) - obb.half[2],
  );
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
};

function* nearbyObbs(
  owner: SceneObb,
  obbs: readonly SceneObb[],
  radius: number,
  probeOffset: number,
): IterableIterator<SceneObb> {
  const pad = radius + probeOffset;
  const minX = owner.aabbMin[0] - pad;
  const minY = owner.aabbMin[1] - pad;
  const minZ = owner.aabbMin[2] - pad;
  const maxX = owner.aabbMax[0] + pad;
  const maxY = owner.aabbMax[1] + pad;
  const maxZ = owner.aabbMax[2] + pad;
  for (const other of obbs) {
    if (
      other.id !== owner.id &&
      other.aabbMax[0] >= minX &&
      other.aabbMin[0] <= maxX &&
      other.aabbMax[1] >= minY &&
      other.aabbMin[1] <= maxY &&
      other.aabbMax[2] >= minZ &&
      other.aabbMin[2] <= maxZ
    ) {
      yield other;
    }
  }
}

const collectAoNeighbors = (
  owner: SceneObb | undefined,
  scene: TextureSceneContext | undefined,
  radius: number,
  regions: readonly TextureRegion[],
  mode: 'contact' | 'bent',
): readonly SceneObb[] | null => {
  const setup = sampleBudget(regions, SURFACE_COST);
  if (setup === null) return null;
  if (setup === 0 || owner === undefined || scene === undefined) return [];

  // Reserve every possible probe before painting, even if a sample could stop early.
  const probes = mode === 'contact' && hasBackProbe(owner) ? 2 : 1;
  const texels = setup / SURFACE_COST;
  const maxNeighbors = Math.floor((MAX_TEXTURE_WORK - setup) / (texels * probes));
  const offset = mode === 'contact' ? CONTACT_PROBE_OFFSET : BENT_PROBE_OFFSET;
  const nearby: SceneObb[] = [];
  for (const other of nearbyObbs(owner, scene.obbs, radius, offset)) {
    if (nearby.length === maxNeighbors) return null;
    nearby.push(other);
  }
  return nearby;
};

const aoStepAt = (
  surface: Readonly<{ readonly point: Vec3; readonly normal: Vec3 }>,
  owner: SceneObb,
  obbs: readonly SceneObb[],
  radius: number,
  strength: number,
): number => {
  const px = surface.point[0];
  const py = surface.point[1];
  const pz = surface.point[2];
  const nx = surface.normal[0] * CONTACT_PROBE_OFFSET;
  const ny = surface.normal[1] * CONTACT_PROBE_OFFSET;
  const nz = surface.normal[2] * CONTACT_PROBE_OFFSET;
  const fx = px + nx;
  const fy = py + ny;
  const fz = pz + nz;
  const hasBack = hasBackProbe(owner);
  const bx = px - nx;
  const by = py - ny;
  const bz = pz - nz;
  let nearest = Infinity;
  for (const other of obbs) {
    const dist = hasBack
      ? Math.min(distanceToObb(fx, fy, fz, other, radius), distanceToObb(bx, by, bz, other, radius))
      : distanceToObb(fx, fy, fz, other, radius);
    if (dist < nearest) nearest = dist;
    if (nearest === 0) break;
  }
  if (nearest >= radius) return 0;
  const factor = strength * (1 - nearest / radius);
  if (factor >= 0.55) return 2;
  return factor >= 0.2 ? 1 : 0;
};

const readAoRadius = (
  entry: ProgramProperty | undefined,
  context: TextureExpressionContext,
  report: TextureReporter,
): number | null => {
  if (entry === undefined) return 1.5;
  const val = context.evaluate(entry.value);
  if (val?.kind !== 'number' || (val.value.unit !== 'unit' && val.value.unit !== 'texel')) {
    report.report(
      entry.value.span,
      'asset.texture.invalid-pattern',
      'AO radius requires a unit or texel scalar.',
    );
    return null;
  }
  const num = Number(val.value.numerator) / Number(val.value.denominator);
  if (!Number.isFinite(num) || num <= 0 || num > 16) {
    report.report(
      entry.value.span,
      'asset.texture.invalid-pattern',
      'AO radius must be positive and at most 16.',
    );
    return null;
  }
  return num;
};

const readAoParams = (
  statement: PatternStatement,
  context: TextureExpressionContext,
  report: TextureReporter,
): Readonly<{ readonly strength: number; readonly radius: number }> | null => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.ao!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return null;
  const strength = readBoundedRatio(entries.get('strength'), 0.8, 'AO strength', context, report);
  const radius = readAoRadius(entries.get('radius'), context, report);
  return strength === null || radius === null ? null : { strength, radius };
};

const applyAoRegion = (
  grid: PaintGrid,
  region: TextureRegion,
  owner: SceneObb,
  obbs: readonly SceneObb[],
  radius: number,
  strength: number,
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const surface = texelSurfaceAndNormal(owner, region, x, y);
      const step = aoStepAt(surface, owner, obbs, radius, strength);
      const index = (region.y + y) * grid.width + region.x + x;
      if (step > grid.ao[index]!) grid.ao[index] = step;
    }
  }
};

/** Accumulate pure-CPU 3D Contact AO darkening steps from neighboring scene OBBs. */
export const applyAoPattern = (
  statement: PatternStatement,
  chartKey: string,
  regions: readonly TextureRegion[],
  context: TextureExpressionContext,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  report: TextureReporter,
): boolean => {
  const params = readAoParams(statement, context, report);
  if (params === null) return false;
  const owner = scene?.byChart.get(chartKey)?.[0];
  const nearby = collectAoNeighbors(owner, scene, params.radius, regions, 'contact');
  if (nearby === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Contact AO exceeds the bounded work budget.',
    );
    return false;
  }
  if (owner === undefined || nearby.length === 0) return true;
  for (const region of regions)
    applyAoRegion(grid, region, owner, nearby, params.radius, params.strength);
  return true;
};

const bentAoAtTexel = (
  surface: Readonly<{ readonly point: Vec3; readonly normal: Vec3 }>,
  nearby: readonly SceneObb[],
  radius: number,
): number => {
  const px = surface.point[0] + surface.normal[0] * BENT_PROBE_OFFSET;
  const py = surface.point[1] + surface.normal[1] * BENT_PROBE_OFFSET;
  const pz = surface.point[2] + surface.normal[2] * BENT_PROBE_OFFSET;
  let nearest = Infinity;
  for (const other of nearby) {
    const d = distanceToObb(px, py, pz, other, radius);
    if (d < nearest) nearest = d;
    if (nearest === 0) break;
  }
  if (nearest >= radius) return 0;
  return 1 - nearest / radius;
};

/** Compute continuous pure-CPU 3D Bent-AO values in [0, 1] for a single-owner chart when neighboring OBBs exist. */
export const computeBentAoForChart = (
  chartKey: string,
  width: number,
  height: number,
  regions: readonly TextureRegion[],
  scene: TextureSceneContext | undefined,
): Float32Array | undefined => {
  if (scene === undefined) return undefined;
  const owners = scene.byChart.get(chartKey);
  if (owners === undefined || owners.length !== 1) return undefined;
  const owner = owners[0]!;
  const radius = 1.6;
  const nearby = collectAoNeighbors(owner, scene, radius, regions, 'bent');
  if (nearby === null || nearby.length === 0) return undefined;
  const out = new Float32Array(width * height);
  for (const region of regions) {
    for (let y = 0; y < region.height; y += 1) {
      for (let x = 0; x < region.width; x += 1) {
        const surface = texelSurfaceAndNormal(owner, region, x, y);
        out[(region.y + y) * width + region.x + x] = bentAoAtTexel(surface, nearby, radius);
      }
    }
  }
  return out;
};
