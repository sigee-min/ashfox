/** The road lights of a world: what the streetlight planner reads of the zones and what it sets. */
import { contentOf, lightOf, sectionOf } from './lookup';
import { propsOf } from './kit';
import { planStreetlights, type LightPlan, type LightPolicy } from './streetlights';
import { cellKey } from './surfaceMix';
import type { RegionalInput, RegionalPlan, ZonePlan } from './types';
import type { LaidZone } from './zone';

/** The least distance of each declared road light, by the id its lamps carry. */
const declaredOf = ({ packs, intent }: RegionalInput): ReadonlyMap<string, number> =>
  new Map(
    packs.flatMap(({ module, content }) =>
      Object.entries(content).flatMap(([name, entry]) =>
        entry.kind === 'light'
          ? [
              [
                lightOf(packs, { path: module.path, name }, intent.span).id,
                entry.separation,
              ] as const,
            ]
          : [],
      ),
    ),
  );

const policiesOf = (input: RegionalInput) => {
  const policies = new Map<string, LightPolicy>();
  const ofPath = new Map<string, string>();
  const prop = propsOf(input, input.intent.span);
  for (const path of input.intent.paths) {
    const { lights, surfaces } = sectionOf(input.packs, path);
    if (!lights) continue;
    const { id, spacing, separation, clear, rise } = lights;
    ofPath.set(path.symbol, id);
    const street = contentOf(input.packs, path.street, 'street', path.span);
    const policy = { prop: prop(street.lights!), spacing, separation, clear, rise: 2 * rise };
    policies.set(id, { ...policy, plinth: surfaces.plinth!.id });
  }
  return { policies, ofPath };
};

const omitted = (
  { intent }: RegionalInput,
  { omissions }: LightPlan,
): RegionalPlan['warnings'] => {
  // A spot another lamp is near enough to light is no gap.
  const gaps = omissions.filter(({ reason }) => reason !== 'separation');
  if (gaps.length === 0) return [];
  const reasons = [...new Set(gaps.map(({ reason }) => reason))].sort().join(', ');
  const message =
    `${gaps.length} places due a road light stand without one, the first at ${gaps[0]!.at}: ` +
    `no legal spot nearby (${reasons}).`;
  return [{ severity: 'warning', code: 'light.omitted', file: intent.sourcePath, message }];
};

export const lightZones = (
  input: RegionalInput,
  sited: readonly ZonePlan[],
  laid: readonly LaidZone[],
) => {
  const { policies, ofPath } = policiesOf(input);
  const declared = declaredOf(input);
  const fixed = [...sited, ...laid.map(({ zone }) => zone)].flatMap(({ objects }) =>
    objects.flatMap(({ packId, footprint }) => {
      const away = declared.get(packId);
      return away === undefined ? [] : [{ x: footprint.minX, z: footprint.minZ, away }];
    }),
  );
  const plan = planStreetlights({
    policies,
    fixed,
    zones: laid.map(({ zone, dressing }) => ({
      reserved: dressing.reserved,
      ground: zone.ground,
      lines: dressing.lots.frontage.edges.map(({ classPathId, centerline }) => ({
        light: ofPath.get(classPathId),
        cells: centerline,
      })),
    })),
  });
  const lit = laid.map((entry, at): LaidZone => {
    const lamps = plan.lamps.filter((lamp) => lamp.zone === at);
    if (lamps.length === 0) return entry;
    const { zone } = entry;
    const plinths = new Map(
      lamps.flatMap(({ plinth }) => (plinth ? [[cellKey(plinth.x, plinth.z), plinth]] : [])),
    );
    const kit = lamps.flatMap(({ object, file }) =>
      file ? [[object.packId, file] as const] : [],
    );
    return {
      ...entry,
      zone: {
        ...zone,
        ground: [
          ...zone.ground.filter(({ x, z }) => !plinths.has(cellKey(x, z))),
          ...plinths.values(),
        ],
        objects: [...zone.objects, ...lamps.map(({ object }) => object)],
        kit: new Map([...zone.kit, ...kit]),
      },
    };
  });
  return { laid: lit, warnings: omitted(input, plan) };
};
