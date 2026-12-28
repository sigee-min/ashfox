/**
 * The camera coverage a world declares (#3720) and the extent of ground that follows from it.
 *
 * Owner: regional delivery.
 * Guarantees:
 * - A world without `eye_above`, `travel` and `projection_scale` is refused, as is one whose
 *   declaration leaves out ground it covers, its start view, a declared view or a roof.
 * - The extent ends where all that is missing covers less than one pixel row on the view axis:
 *   `projection_scale` times the rise from the lowest far ground to the highest eye, from every
 *   place in `travel`. The heights are bounds of the terrain rule, so they depend on no extent.
 */
import type {
  RegionalError,
  RegionalInput,
  RegionalPlan,
} from '../../../../../compiler/world/regional';
import { projectTerrain } from '../../../../../compiler/world/regional/volume';
import { normalizeTerrain, sampleBaseTicks } from '../../../../../compiler/world/regions';
import { EYE_METRES, type ResolvedRegionalScene } from './scene';

const metres = (value: number) => `${Math.round(value * 10) / 10}m`;

/** The declaration in metres. The world block is read before its `block`, in millimetres. */
const declaredOf = ({ intent }: RegionalInput) => ({
  above: intent.eye_above! / 1000,
  width: intent.travel![0] / 1000,
  depth: intent.travel![1] / 1000,
});

/** Why a declared view is not covered, or nothing when it is. */
const viewProblem = (
  { name, properties }: RegionalInput['intent']['previews'][number],
  file: ResolvedRegionalScene['file'],
  scale: number,
  outside: (point: readonly number[]) => string | undefined,
): string | undefined => {
  const { at, camera, size } = properties;
  // A top view looks straight down at the terrain and sees no edge of it.
  if (camera === 'top') return undefined;
  const place = at && outside(at as readonly number[]);
  if (place) return `Preview "${name}" ${place}.`;
  if (!size) return undefined;
  const rows = (size as readonly number[])[1]!;
  const { fov } = file.previews.find((view) => view.name === name)!.camera;
  const pixels = rows / (2 * Math.tan((fov * Math.PI) / 360));
  if (pixels <= scale) return undefined;
  const drawn = `draws ${rows} rows at ${fov} degrees, ${Math.ceil(pixels)} pixels per unit`;
  return `Preview "${name}" ${drawn}, over projection_scale = ${scale}.`;
};

/** Why the declaration of the world does not cover it, or nothing when it does. */
export const coverageRefusal = (
  input: RegionalInput,
  plan: RegionalPlan,
  { file }: ResolvedRegionalScene,
): RegionalError | undefined => {
  const { intent } = input;
  const { eye_above: stated, travel, projection_scale: scale, name, span } = intent;
  if (stated === undefined || !travel || scale === undefined) {
    const why =
      file.atmosphere.fogDensity > 0
        ? 'declares no coverage, and haze never hides the ground fully'
        : 'has no haze and declares no coverage, so no extent of ground hides its edge';
    const message = `World "${name}" ${why}. Add eye_above, travel and projection_scale to it.`;
    return { code: 'world.missing-coverage', message, span };
  }
  const tooSmall = (message: string, at = span) => ({
    code: 'world.coverage-too-small',
    message,
    span: at,
  });
  const { above, width, depth } = declaredOf(input);
  const { widthMeters, depthMeters } = plan.terrain;
  const bounds = `(${metres(widthMeters)}, ${metres(depthMeters)})`;
  const declared = `(${metres(width)}, ${metres(depth)})`;
  if (width < widthMeters || depth < depthMeters) {
    return tooSmall(`travel ${declared} is smaller than the terrain ${bounds} a visitor walks.`);
  }
  const terrain = normalizeTerrain(plan.terrain);
  const bm = terrain.blockMeters;
  /** Why an eye at `point`, in blocks, is not covered. */
  const outside = (point: readonly number[]): string | undefined => {
    const [x, y, z] = point as [number, number, number];
    if (Math.abs(x * bm) > width / 2 || Math.abs(z * bm) > depth / 2) {
      return `stands outside travel ${declared}`;
    }
    const bx = Math.floor(x),
      bz = Math.floor(z);
    const ground =
      projectTerrain(plan.field, terrain.tileBlocks)?.height(bx, bz, y * 2) ??
      sampleBaseTicks(bx, bz, plan.seed, terrain, []);
    const height = (y - Math.max(ground, terrain.seaLevelTicks) / 2) * bm;
    if (height <= above) return undefined;
    return `stands ${metres(height)} above the ground or water, over eye_above = ${metres(above)}`;
  };
  for (const preview of intent.previews) {
    const problem = viewProblem(preview, file, scale, outside);
    if (problem) return tooSmall(problem, preview.fieldSpans?.[''] ?? span);
  }
  // A start on a declared view is named by that view above; this is the start on a plaza.
  const start = outside(file.start.position);
  if (start) return tooSmall(`The start view ${start}.`);
  for (const { id, origin, topTick } of plan.zones.flatMap((zone) => zone.structures)) {
    const height = ((topTick - origin.y) / 2) * bm + EYE_METRES;
    if (height <= above) continue;
    const who = `A walker on the roof of structure "${id}" stands ${metres(height)}`;
    return tooSmall(`${who} above the ground, over eye_above = ${metres(above)}.`);
  }
  return undefined;
};

/** How far from the terrain centre the ground has to go on, in blocks, for a covered world. */
export const coverageReach = (input: RegionalInput, plan: RegionalPlan): number => {
  const terrain = normalizeTerrain(plan.terrain);
  const { baseElevationTicks: base, reliefTicks: relief, seaLevelTicks: sea } = terrain;
  const ridges = terrain.landforms.filter((landform) => landform.kind === 'ridge');
  // Ridges that share a column have discs that meet, so no column rises above this.
  const ridge = Math.max(
    0,
    ...ridges.map((one) =>
      ridges
        .filter((o) => Math.hypot(o.x - one.x, o.z - one.z) < o.radiusBlocks + one.radiusBlocks)
        .reduce((sum, o) => sum + o.deltaTicks, 0),
    ),
  );
  const top = Math.max(sea, base + relief + ridge, plan.field.top) / 2;
  // Beyond the landforms the ground is the base and its relief, and water lies at the sea or above.
  const far = Math.min(sea, base - relief) / 2;
  const { above, width, depth } = declaredOf(input);
  const rise = top + above / terrain.blockMeters - far;
  const travel = Math.max(width, depth) / 2 / terrain.blockMeters;
  const features = terrain.landforms.map(
    (l) => Math.max(Math.abs(l.x), Math.abs(l.z)) + l.radiusBlocks,
  );
  return Math.max(travel + input.intent.projection_scale! * rise, ...features);
};
